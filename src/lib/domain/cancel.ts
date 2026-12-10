import { db } from "../db";
import { AppError, badRequest, conflict, notFound } from "../errors";
import { log } from "../log";
import { announce, getOrder, transition, type Actor, type OrderRow } from "./orders";
import { releasePromo } from "./promo";
import { statusLabel } from "./status";
import { enqueueRefund, kickRefunds } from "./refunds";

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
export async function operatorRefund(p: { orderId: string; amount: number; clientKey: string; operatorId: number; reason: string }): Promise<void> {
  if (!Number.isInteger(p.amount) || p.amount <= 0) throw badRequest("Некоректна сума");
  const key = `refund:${p.orderId}:${p.clientKey}`;
  const existing = await db.read("refund_jobs.byKey", "SELECT id FROM refund_jobs WHERE key = $1", [key]);
  if (existing[0]) return; // retry of the same operator action
  const o = await getOrder(db, p.orderId);
  if (!o) throw notFound();
  if (!REFUNDABLE_STATUSES.has(o.status)) {
    throw conflict("INVALID_STATE", "Повернення доступне для доставленого або скасованого замовлення; активне замовлення спершу скасуйте");
  }
  if (p.amount > o.paid_amount - o.refund_requested) {
    throw conflict("REFUND_EXCEEDS", `Можна повернути не більше ${(o.paid_amount - o.refund_requested) / 100} ₴ (списано ${o.paid_amount / 100} ₴, уже заявлено ${o.refund_requested / 100} ₴)`);
  }
  try {
    const ok = await enqueueRefund(db, { orderId: p.orderId, key, amount: p.amount, reason: p.reason, actorRole: "operator", actorId: p.operatorId });
    if (!ok) throw conflict("REFUND_EXCEEDS", "Сума повернень перевищила б списану суму");
  } catch (e) {
    if (e instanceof AppError) throw e;
    if ((e as { code?: string }).code === "23505") return; // concurrent identical request
    throw e;
  }
  kickRefunds();
}
