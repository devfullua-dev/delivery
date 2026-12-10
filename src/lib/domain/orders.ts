import { config } from "../config";
import { db, type Q } from "../db";
import { log } from "../log";
import { publish } from "../redis";
import { allowedFrom, type ActorRole, type OrderStatus } from "./status";

export interface Actor {
  role: ActorRole;
  id: number | null;
}
export const SYSTEM: Actor = { role: "system", id: null };

export interface OrderRow {
  id: string; // bigint comes back as string from pg
  customer_id: number;
  restaurant_id: number;
  courier_id: number | null;
  status: OrderStatus;
  cancel_reason: string | null;
  delivery_address: string;
  delivery_lat: number;
  delivery_lng: number;
  customer_phone: string;
  subtotal: number;
  discount: number;
  delivery_fee: number;
  total: number;
  promo_code: string | null;
  paid_amount: number;
  refund_requested: number;
  refunded_amount: number;
  restaurant_deadline: Date | null;
  created_at: Date;
  updated_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  courier_assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  version: number;
}

/** Per-target extra assignments. Static SQL fragments only; values go through params $10/$11. */
const EXTRA_SET: Partial<Record<OrderStatus, string>> = {
  accepted: ", paid_at = now(), paid_amount = $10::int, restaurant_deadline = now() + make_interval(secs => $11::double precision)",
  payment_failed: "",
  cooking: ", accepted_at = now(), restaurant_deadline = NULL",
  searching_courier: ", ready_at = now()",
  courier_to_restaurant: ", courier_id = $10::int, courier_assigned_at = now()",
  in_transit: ", picked_up_at = COALESCE($12::timestamptz, now())",
  delivered: ", delivered_at = COALESCE($12::timestamptz, now())",
  cancelled: ", cancelled_at = now(), cancel_reason = $6, restaurant_deadline = NULL",
};

export interface TransitionInput {
  orderId: string | number;
  to: OrderStatus;
  actor: Actor;
  reason?: string | null;
  clientAt?: Date | null;
  details?: Record<string, unknown>;
  /** For "accepted": paid amount. For "courier_to_restaurant": courier id. */
  value?: number;
  /** Only succeed if the order is assigned to this courier. */
  guardCourierId?: number;
  /** Only succeed if the order belongs to this restaurant. */
  guardRestaurantId?: number;
  /** Only succeed if the order belongs to this customer. */
  guardCustomerId?: number;
}

/**
 * The single way to change an order status.
 *
 * Compare-and-set: the row is locked only if its CURRENT status is one of the statuses from
 * which `actor.role` may move to `to` (see TRANSITIONS). Under READ COMMITTED, a concurrent
 * change makes the re-checked WHERE fail, so exactly one of N racing transitions wins — no
 * matter which instance or timer issued it. The audit event is written by the same statement.
 * Returns the updated row, or null if the transition is not allowed from the current state.
 */
export async function transition(q: Q, t: TransitionInput): Promise<(OrderRow & { prev_status: OrderStatus }) | null> {
  const from = allowedFrom(t.to, t.actor.role);
  if (from.length === 0) return null;
  const extra = EXTRA_SET[t.to] ?? "";
  const guards = [
    t.guardCourierId !== undefined ? "AND courier_id = $13::int" : "",
    t.guardRestaurantId !== undefined ? "AND restaurant_id = $14::int" : "",
    t.guardCustomerId !== undefined ? "AND customer_id = $15::int" : "",
  ].join(" ");
  const timeoutSec = config.restaurantTimeoutMs() / 1000;
  const v10 = t.to === "accepted" || t.to === "courier_to_restaurant" ? (t.value ?? 0) : null;
  const rows = await q.write<OrderRow & { prev_status: OrderStatus }>(
    `orders.transition->${t.to}`,
    // `p` only pins parameter types so that params unused by this particular target do not fail parsing.
    `WITH p AS (SELECT $10::int, $11::double precision, $12::timestamptz, $13::int, $14::int, $15::int, $6::text),
     old AS (
       SELECT id, status FROM orders WHERE id = $1 AND status = ANY($2::text[]) ${guards} FOR UPDATE
     ), upd AS (
       UPDATE orders o SET status = $3, version = o.version + 1, updated_at = now() ${extra}
       FROM old WHERE o.id = old.id
       RETURNING o.*, old.status AS prev_status
     ), ev AS (
       INSERT INTO order_events (order_id, kind, from_status, to_status, actor_role, actor_id, reason, instance, client_at, details)
       SELECT id, 'status', prev_status, status, $4, $5, $6, $7, $8, $9::jsonb FROM upd
     )
     SELECT * FROM upd`,
    [
      t.orderId,
      from,
      t.to,
      t.actor.role,
      t.actor.id,
      t.reason ?? null,
      config.instanceId(),
      t.clientAt ?? null,
      t.details ? JSON.stringify(t.details) : null,
      v10,
      t.to === "accepted" ? timeoutSec : null,
      t.to === "in_transit" || t.to === "delivered" ? (t.clientAt ?? null) : null,
      t.guardCourierId ?? null,
      t.guardRestaurantId ?? null,
      t.guardCustomerId ?? null,
    ],
  );
  const row = rows[0] ?? null;
  if (row) {
    log.info("order.status", {
      orderId: row.id,
      from: row.prev_status,
      to: row.status,
      reason: t.reason ?? undefined,
      actor: t.actor.role,
      actorId: t.actor.id ?? undefined,
      clientAt: t.clientAt?.toISOString(),
    });
  } else {
    log.info("order.status_rejected", { orderId: String(t.orderId), to: t.to, actor: t.actor.role, allowedFrom: from });
  }
  return row;
}

/** Notify every interested party; events are hints, clients re-fetch authoritative state. */
export async function announce(o: Pick<OrderRow, "id" | "status" | "restaurant_id" | "courier_id" | "customer_id">): Promise<void> {
  const ev = { type: "order", orderId: String(o.id), status: o.status, courierId: o.courier_id ?? null };
  await Promise.all([
    publish(`order:${o.id}`, ev),
    publish(`kitchen:${o.restaurant_id}`, ev),
    publish(`customer:${o.customer_id}`, ev),
    publish("ops", ev),
    o.courier_id ? publish(`courier:${o.courier_id}`, ev) : Promise.resolve(),
  ]);
}

export async function getOrder(q: Q, id: string | number): Promise<OrderRow | null> {
  if (!/^\d{1,18}$/.test(String(id))) return null;
  const rows = await q.read<OrderRow>("orders.byId", "SELECT * FROM orders WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export async function addEvent(
  q: Q,
  e: { orderId: string | number; kind: string; actor: Actor; reason?: string; details?: Record<string, unknown>; clientAt?: Date | null },
): Promise<void> {
  await q.write(
    `order_events.insert:${e.kind}`,
    `INSERT INTO order_events (order_id, kind, actor_role, actor_id, reason, instance, details, client_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [e.orderId, e.kind, e.actor.role, e.actor.id, e.reason ?? null, config.instanceId(), e.details ? JSON.stringify(e.details) : null, e.clientAt ?? null],
  );
}

export { db };
