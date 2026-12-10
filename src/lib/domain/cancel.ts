import { db } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { log } from "../log";
import { announce, getOrder, transition, type Actor, type OrderRow } from "./orders";
import { releasePromo } from "./promo";
import { statusLabel } from "./status";
import { chargeKey, getCharge } from "./payment-gateway";
import { awaitRefundOutcome, enqueueRefund, kickRefunds, refundErrorText } from "./refunds";

export interface CancelInput {
  orderId: string | number;
  actor: Actor;
  reason: string;
  /** Kopecks to refund; undefined => everything that was paid and not yet refunded. */
  refundAmount?: number;
  guardCustomerId?: number;
  guardRestaurantId?: number;
}

/**
 * Cancel an order: status CAS + refund outbox job + promo release + withdrawal of a pending
 * courier offer, all in ONE transaction. Whoever wins the CAS (restaurant timer on any instance,
 * restaurant, customer, operator) is the only one that refunds and releases the promo.
 */
export async function cancelOrder(input: CancelInput): Promise<OrderRow> {
  const res = await db.tx("order.cancel", async (q) => {
    const o = await transition(q, {
      orderId: input.orderId,
      to: "cancelled",
      actor: input.actor,
      reason: input.reason,
      guardCustomerId: input.guardCustomerId,
      guardRestaurantId: input.guardRestaurantId,
    });
    if (!o) return null;
    const available = o.paid_amount - o.refund_requested;
    const amount = input.refundAmount === undefined ? available : input.refundAmount;
    if (amount < 0 || amount > available) {
      throw badRequest(`Сума повернення має бути від 0 до ${available / 100} ₴`);
    }
    if (amount > 0) {
      await enqueueRefund(q, { orderId: o.id, key: `cancel:${o.id}`, amount, reason: input.reason, actorRole: input.actor.role, actorId: input.actor.id });
    }
    const released = await releasePromo(q, o.id);
    await q.write("courier_offers.withdraw", "UPDATE courier_offers SET state = 'withdrawn', responded_at = now() WHERE order_id = $1 AND state = 'pending'", [o.id]);
    log.info("order.cancelled", { orderId: o.id, reason: input.reason, refund: amount, promoReleased: released });
    return o;
  });
  if (!res) {
    const cur = await getOrder(db, input.orderId);
    // Someone else's order must look exactly like a missing one (no status leak).
    if (!cur || (input.guardCustomerId !== undefined && cur.customer_id !== input.guardCustomerId) || (input.guardRestaurantId !== undefined && cur.restaurant_id !== input.guardRestaurantId)) {
      throw notFound("Замовлення не знайдено");
    }
    throw conflict("INVALID_TRANSITION", `Неможливо скасувати замовлення у статусі «${statusLabel(cur.status)}»`, { status: cur.status });
  }
  kickRefunds();
  await announce(res);
  return res;
}

/**
 * Partial or full refund by an operator on a cancelled OR delivered order (e.g. a missing dish).
 * Idempotent by clientKey; `enqueueRefund` atomically enforces refund_requested + amount ≤ paid_amount,
 * and the payment stub enforces refunded + amount ≤ charged — no double refund, no refund over the charge.
 */
const REFUNDABLE_STATUSES = new Set(["cancelled", "delivered"]);
export interface RefundResult {
  refundId: string;
  amount: number;
  /** done = money returned; failed = the provider refused (see `error`); pending = still being processed. */
  status: "pending" | "done" | "failed";
  error: string | null;
  /** true = this key was already processed; nothing new was requested. */
  replay: boolean;
}

/**
 * Operator refund (partial or full) of a delivered / cancelled order, idempotent by `clientKey`.
 * Everything happens in ONE transaction under the order's row lock: look up the key first — a retry
 * (sequential or concurrent) gets the stored result back instead of being re-checked against the
 * remaining limit as if it were a new refund — then check the limit and enqueue.
 */
export async function operatorRefund(p: { orderId: string; amount: number; clientKey: string; operatorId: number; reason: string }): Promise<RefundResult> {
  if (!Number.isInteger(p.amount) || p.amount <= 0) throw badRequest("Некоректна сума");
  const key = `refund:${p.orderId}:${p.clientKey}`;
  // Ask the provider BEFORE the transaction: a call inside it would take a second connection from the
  // same pool while holding one (and the order lock) — enough concurrent refunds would deadlock the pool.
  const ch = await getCharge(chargeKey(p.orderId));
  const res = await db.tx("refund.operator", async (q) => {
    const locked = await q.write<{ status: OrderRow["status"]; paid_amount: number; refund_requested: number }>(
      "orders.lockForRefund",
      "SELECT status, paid_amount, refund_requested FROM orders WHERE id = $1 FOR UPDATE",
      [p.orderId],
    );
    const o = locked[0];
    if (!o) throw notFound();
    const prev = await q.read<{ id: string; amount: number; status: RefundResult["status"]; last_error: string | null }>("refund_jobs.byKey", "SELECT id::text, amount, status, last_error FROM refund_jobs WHERE key = $1", [key]);
    if (prev[0]) {
      if (prev[0].amount !== p.amount) {
        throw conflict("IDEMPOTENCY_KEY_REUSED", `Цей ключ уже використано для повернення ${prev[0].amount / 100} ₴; для нової суми потрібна нова операція`);
      }
      return { refundId: prev[0].id, amount: prev[0].amount, status: prev[0].status, error: prev[0].status === "failed" ? refundErrorText(prev[0].last_error) : null, replay: true };
    }
    if (!REFUNDABLE_STATUSES.has(o.status)) {
      throw conflict("INVALID_STATE", "Повернення доступне для доставленого або скасованого замовлення; активне замовлення спершу скасуйте");
    }
    // Without a completed charge there is nothing to refund: the operator must hear it now, not find
    // a job silently stuck in the queue. (Checked after the key lookup, so a retry still gets its answer.)
    if (!ch || ch.status !== "succeeded") {
      throw conflict("NO_CHARGE", ch ? "Списання за це замовлення не завершене — повертати нічого" : "У платіжного провайдера немає списання за це замовлення — повертати нічого");
    }
    if (p.amount > o.paid_amount - o.refund_requested) {
      throw conflict("REFUND_EXCEEDS", `Можна повернути не більше ${(o.paid_amount - o.refund_requested) / 100} ₴ (списано ${o.paid_amount / 100} ₴, уже заявлено ${o.refund_requested / 100} ₴)`);
    }
    const ok = await enqueueRefund(q, { orderId: p.orderId, key, amount: p.amount, reason: p.reason, actorRole: "operator", actorId: p.operatorId });
    if (!ok) throw conflict("REFUND_EXCEEDS", "Сума повернень перевищила б списану суму");
    const [job] = await q.read<{ id: string }>("refund_jobs.byKey", "SELECT id::text FROM refund_jobs WHERE key = $1", [key]);
    return { refundId: job!.id, amount: p.amount, status: "pending" as const, error: null, replay: false };
  });
  if (res.replay) {
    log.info("refund.replay", { orderId: p.orderId, refundId: res.refundId, amount: res.amount });
    return res;
  }
  kickRefunds();
  const outcome = await awaitRefundOutcome(key);
  return { ...res, status: outcome.status, error: outcome.error };
}
