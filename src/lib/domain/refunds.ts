import { config } from "../config";
import { db, type Q } from "../db";
import { errMessage, log } from "../log";
import { publish } from "../redis";
import { chargeKey, refund, REFUND_REJECT_TEXT } from "./payment-gateway";

/**
 * Refund outbox. A refund job is inserted in the SAME transaction that cancels the order (or by an
 * operator's partial refund). Any instance may process it; a job is leased with
 * `FOR UPDATE SKIP LOCKED` + `next_attempt_at`, so if the instance dies mid-way the lease expires
 * and another instance retries. The provider refund is idempotent by the job key, and marking the
 * job done is a CAS on `status = 'pending'`, so the money moves exactly once.
 */

export interface RefundJob {
  id: string;
  order_id: string;
  key: string;
  amount: number;
  reason: string;
  attempts: number;
}

/** Reserve `amount` of the paid sum for refunding and enqueue a job. Returns false if it would exceed the charge. */
export async function enqueueRefund(q: Q, p: { orderId: string | number; key: string; amount: number; reason: string; actorRole: string; actorId: number | null }): Promise<boolean> {
  if (p.amount <= 0) return false;
  const rows = await q.write<{ id: string }>(
    "refund_jobs.enqueue",
    `WITH rr AS (
       UPDATE orders SET refund_requested = refund_requested + $3
       WHERE id = $1 AND refund_requested + $3 <= paid_amount RETURNING id
     ), job AS (
       INSERT INTO refund_jobs (order_id, key, amount, reason) SELECT id, $2, $3, $4 FROM rr RETURNING id, order_id
     ), ev AS (
       INSERT INTO order_events (order_id, kind, actor_role, actor_id, reason, instance, details)
       SELECT order_id, 'refund_requested', $5, $6, $4, $7, jsonb_build_object('amount', $3::int, 'key', $2::text) FROM job
     )
     SELECT id FROM job`,
    [p.orderId, p.key, p.amount, p.reason, p.actorRole, p.actorId, config.instanceId()],
  );
  return rows.length > 0;
}

const LEASE_SEC = 20;

export async function processRefundJobs(limit = 10): Promise<number> {
  const jobs = await db.write<RefundJob>(
    "refund_jobs.lease",
    `UPDATE refund_jobs SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => $2)
     WHERE id IN (
       SELECT id FROM refund_jobs WHERE status = 'pending' AND next_attempt_at <= now()
       ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
     ) RETURNING id, order_id, key, amount, reason, attempts`,
    [limit, LEASE_SEC],
  );
  await Promise.all(jobs.map((j) => runJob(j)));
  return jobs.length;
}

async function runJob(job: RefundJob): Promise<void> {
  try {
    const res = await refund(job.key, chargeKey(job.order_id), job.amount);
    if (res.status === "rejected") {
      // A refusal is final (unlike a provider outage): retrying the same request cannot succeed.
      // Fail the job, release the reserved amount and leave a visible trace for the operator.
      const text = `Провайдер відмовив у поверненні: ${REFUND_REJECT_TEXT[res.reason]}`;
      const failed = await db.write<{ order_id: string }>(
        "refund_jobs.fail",
        `WITH j AS (
           UPDATE refund_jobs SET status = 'failed', failed_at = now(), last_error = $2 WHERE id = $1 AND status = 'pending' RETURNING order_id, amount, key
         ), o AS (
           UPDATE orders SET refund_requested = refund_requested - j.amount, updated_at = now() FROM j WHERE orders.id = j.order_id RETURNING orders.id
         ), ev AS (
           INSERT INTO order_events (order_id, kind, actor_role, reason, instance, details)
           SELECT order_id, 'refund_failed', 'system', $3, $4, jsonb_build_object('amount', amount, 'key', key, 'code', $2::text) FROM j
         )
         SELECT order_id::text FROM j`,
        [job.id, res.reason, text, config.instanceId()],
      );
      if (failed[0]) {
        log.error("refund.failed", { jobId: job.id, orderId: job.order_id, amount: job.amount, reason: res.reason });
        await publish(`order:${job.order_id}`, { type: "refund", orderId: job.order_id });
        await publish("ops", { type: "refund", orderId: job.order_id });
      }
      return;
    }
    const done = await db.write<{ order_id: string; customer_id: number }>(
      "refund_jobs.complete",
      `WITH j AS (
         UPDATE refund_jobs SET status = 'done', done_at = now() WHERE id = $1 AND status = 'pending' RETURNING order_id, amount, key
       ), o AS (
         UPDATE orders SET refunded_amount = refunded_amount + j.amount, updated_at = now() FROM j WHERE orders.id = j.order_id
         RETURNING orders.id, orders.customer_id
       ), ev AS (
         INSERT INTO order_events (order_id, kind, actor_role, reason, instance, details)
         SELECT order_id, 'refund_done', 'system', 'payment provider confirmed refund', $2, jsonb_build_object('amount', amount, 'key', key) FROM j
       )
       SELECT o.id AS order_id, o.customer_id FROM o`,
      [job.id, config.instanceId()],
    );
    if (done[0]) {
      log.info("refund.done", { jobId: job.id, orderId: job.order_id, amount: job.amount });
      await publish(`order:${job.order_id}`, { type: "refund", orderId: job.order_id });
      await publish("ops", { type: "refund", orderId: job.order_id });
    }
  } catch (e) {
    const backoff = Math.min(60, 2 ** Math.min(job.attempts, 6));
    log.warn("refund.retry", { jobId: job.id, orderId: job.order_id, attempt: job.attempts, error: errMessage(e), backoffSec: backoff });
    await db
      .write("refund_jobs.backoff", "UPDATE refund_jobs SET last_error = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1 AND status = 'pending'", [job.id, errMessage(e), backoff])
      .catch(() => undefined);
  }
}

export interface RefundOutcome {
  status: "pending" | "done" | "failed";
  error: string | null;
}

/**
 * Waits briefly for a just-enqueued refund to finish, so the operator sees the provider's answer
 * (done / refused) right away instead of "queued". Still "pending" after the timeout = the provider
 * is slow or unavailable; the worker keeps retrying and the order history shows the result.
 */
export async function awaitRefundOutcome(key: string, timeoutMs = 6000): Promise<RefundOutcome> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const [j] = await db.read<{ status: RefundOutcome["status"]; last_error: string | null }>("refund_jobs.outcome", "SELECT status, last_error FROM refund_jobs WHERE key = $1", [key]);
    if (!j) return { status: "failed", error: "Повернення не знайдено" };
    if (j.status === "done") return { status: "done", error: null };
    if (j.status === "failed") return { status: "failed", error: refundErrorText(j.last_error) };
    if (Date.now() >= until) return { status: "pending", error: null };
    await new Promise((r) => setTimeout(r, 300));
  }
}

export function refundErrorText(code: string | null): string {
  const known = code && code in REFUND_REJECT_TEXT ? REFUND_REJECT_TEXT[code as keyof typeof REFUND_REJECT_TEXT] : code;
  return `Провайдер відмовив у поверненні: ${known ?? "невідома причина"}`;
}

/** Fire-and-forget: process right away for low latency; the worker loop is the safety net. */
export function kickRefunds(): void {
  void processRefundJobs().catch((e) => log.warn("refund.kick_failed", { error: errMessage(e) }));
}
