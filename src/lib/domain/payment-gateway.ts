import { config } from "../config";
import { db, isUniqueViolation } from "../db";
import { log } from "../log";

/**
 * Stub of an external payment provider living inside the project.
 * - every call takes PAYMENT_LATENCY_MS (1.5 s by default);
 * - fails with probability PAYMENT_FAIL_RATE;
 * - charges and refunds are idempotent by key (unique keys in pay_charges / pay_refunds);
 * - the sum of refunds can never exceed the charged amount (CHECK + conditional UPDATE).
 * The app talks to the provider only through `charge`, `getCharge`, `refund`.
 */

export type ChargeStatus = "pending" | "succeeded" | "failed";
export interface ChargeResult {
  key: string;
  status: ChargeStatus;
  amount: number;
  error?: string | null;
}

export class PaymentUnavailableError extends Error {
  constructor(message = "Платіжний сервіс тимчасово недоступний") {
    super(message);
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const shouldFail = () => Math.random() < config.paymentFailRate();
/** A pending charge older than this is considered lost by the provider and is failed. */
const STALE_PENDING_MS = 15_000;

export function chargeKey(orderId: string | number): string {
  return `order:${orderId}`;
}

export async function getCharge(key: string): Promise<ChargeResult | null> {
  // Staleness is decided in SQL: an age in ms as int4 overflows for charges older than ~25 days.
  const rows = await db.read<{ key: string; status: ChargeStatus; amount: number; error: string | null; stale: boolean }>(
    "pay_charges.byKey",
    "SELECT key, status, amount, error, (now() - created_at > make_interval(secs => $2::float8 / 1000)) AS stale FROM pay_charges WHERE key = $1",
    [key, STALE_PENDING_MS],
  );
  const r = rows[0];
  if (!r) return null;
  if (r.status === "pending" && r.stale) {
    const upd = await db.write<{ status: ChargeStatus }>(
      "pay_charges.fail_stale",
      "UPDATE pay_charges SET status = 'failed', error = 'provider timeout', completed_at = now() WHERE key = $1 AND status = 'pending' RETURNING status",
      [key],
    );
    if (upd[0]) return { key, status: "failed", amount: r.amount, error: "provider timeout" };
    return getCharge(key);
  }
  return { key: r.key, status: r.status, amount: r.amount, error: r.error };
}

/** Idempotent charge. Concurrent / repeated calls with the same key never charge twice. */
export async function charge(key: string, orderId: string | number, amount: number): Promise<ChargeResult> {
  const started = performance.now();
  const inserted = await db.write<{ key: string }>(
    "pay_charges.begin",
    "INSERT INTO pay_charges (key, order_id, amount, status) VALUES ($1, $2, $3, 'pending') ON CONFLICT (key) DO NOTHING RETURNING key",
    [key, orderId, amount],
  );
  if (!inserted[0]) {
    // Someone (a double click, a retry, another instance) already started this charge: wait for its outcome.
    for (let i = 0; i < 40; i++) {
      const existing = await getCharge(key);
      if (existing && existing.status !== "pending") {
        log.info("payment.charge", { key, amount, ms: Math.round(performance.now() - started), result: existing.status, replay: true });
        return existing;
      }
      await sleep(250);
    }
    return { key, status: "pending", amount };
  }
  await sleep(config.paymentLatencyMs());
  const failed = shouldFail();
  const rows = await db.write<{ status: ChargeStatus; error: string | null }>(
    "pay_charges.complete",
    "UPDATE pay_charges SET status = $2, error = $3, completed_at = now() WHERE key = $1 AND status = 'pending' RETURNING status, error",
    [key, failed ? "failed" : "succeeded", failed ? "card declined (simulated)" : null],
  );
  const res: ChargeResult = rows[0] ? { key, amount, status: rows[0].status, error: rows[0].error } : ((await getCharge(key)) ?? { key, amount, status: "failed" });
  log.info("payment.charge", { key, amount, ms: Math.round(performance.now() - started), result: res.status });
  return res;
}

export type RefundRejectReason = "no_charge" | "charge_not_succeeded" | "exceeds_charge";
export type RefundResult = { status: "succeeded"; replay: boolean } | { status: "rejected"; reason: RefundRejectReason };

/** Provider refusals in words an operator can act on. */
export const REFUND_REJECT_TEXT: Record<RefundRejectReason, string> = {
  no_charge: "у платіжного провайдера немає списання за це замовлення",
  charge_not_succeeded: "списання за замовлення не завершене",
  exceeds_charge: "сума повернень перевищила б списану суму",
};

/**
 * Idempotent (partial) refund. Throws PaymentUnavailableError on a simulated provider failure
 * (nothing recorded => safe to retry with the same key).
 */
export async function refund(key: string, chargeKeyValue: string, amount: number): Promise<RefundResult> {
  const started = performance.now();
  const existing = await db.read<{ key: string }>("pay_refunds.byKey", "SELECT key FROM pay_refunds WHERE key = $1", [key]);
  if (existing[0]) {
    log.info("payment.refund", { key, amount, ms: Math.round(performance.now() - started), result: "succeeded", replay: true });
    return { status: "succeeded", replay: true };
  }
  await sleep(config.paymentLatencyMs());
  if (shouldFail()) {
    log.warn("payment.refund", { key, amount, ms: Math.round(performance.now() - started), result: "provider_error" });
    throw new PaymentUnavailableError();
  }
  try {
    const rows = await db.write<{ key: string }>(
      "pay_refunds.apply",
      `WITH c AS (
         UPDATE pay_charges SET refunded = refunded + $3
         WHERE key = $2 AND status = 'succeeded' AND refunded + $3 <= amount
         RETURNING key
       )
       INSERT INTO pay_refunds (key, charge_key, amount, status) SELECT $1, key, $3, 'succeeded' FROM c RETURNING key`,
      [key, chargeKeyValue, amount],
    );
    if (!rows[0]) {
      const ch = await getCharge(chargeKeyValue);
      const reason: RefundRejectReason = !ch ? "no_charge" : ch.status !== "succeeded" ? "charge_not_succeeded" : "exceeds_charge";
      log.warn("payment.refund", { key, amount, ms: Math.round(performance.now() - started), result: `rejected_${reason}` });
      return { status: "rejected", reason };
    }
    log.info("payment.refund", { key, amount, ms: Math.round(performance.now() - started), result: "succeeded" });
    return { status: "succeeded", replay: false };
  } catch (e) {
    if (isUniqueViolation(e)) {
      // A concurrent identical refund won; the whole statement (incl. the charge update) rolled back.
      return { status: "succeeded", replay: true };
    }
    throw e;
  }
}
