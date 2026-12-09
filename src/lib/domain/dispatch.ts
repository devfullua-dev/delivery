import { config } from "../config";
import { db } from "../db";
import { conflict } from "../errors";
import { distanceM } from "../geo";
import { log } from "../log";
import { publish } from "../redis";
import { announce, transition } from "./orders";

/**
 * Courier dispatch.
 *
 * Invariants are enforced by PostgreSQL, so any number of instances may run the dispatcher at once:
 *  - `courier_offers_one_per_order`   — an order is offered to at most one courier at a time;
 *  - `courier_offers_one_per_courier` — a courier never holds two live offers;
 *  - `orders_one_active_per_courier`  — a courier never carries two active orders;
 *  - accept = CAS on the offer (pending & not expired) + CAS on the order (searching & no courier)
 *    in one transaction — an order can never end up with two couriers.
 * Offer expiry (30 s) is a CAS `pending -> expired` with `expires_at <= now()`, executed by whichever
 * instance gets there first; the next nearest free courier is offered on the following tick.
 */

/** A courier who declined / let an offer expire is skipped for this order for this long. */
const REOFFER_COOLDOWN_SEC = 120;

export async function expireOffers(): Promise<number> {
  const rows = await db.write<{ id: string; order_id: string; courier_id: number }>(
    "courier_offers.expire",
    `WITH x AS (
       UPDATE courier_offers SET state = 'expired', responded_at = now()
       WHERE state = 'pending' AND expires_at <= now() RETURNING id, order_id, courier_id
     ), ev AS (
       INSERT INTO order_events (order_id, kind, actor_role, reason, instance, details)
       SELECT order_id, 'offer_expired', 'system', 'courier did not answer in time', $1, jsonb_build_object('courierId', courier_id, 'offerId', id) FROM x
     )
     SELECT * FROM x`,
    [config.instanceId()],
  );
  for (const r of rows) {
    log.info("timer.fired", { timer: "courier_offer_timeout", offerId: r.id, orderId: r.order_id, courierId: r.courier_id });
    await publish(`courier:${r.courier_id}`, { type: "offer_expired", offerId: r.id });
  }
  return rows.length;
}

export async function createOffers(): Promise<number> {
  const orders = await db.read<{ id: string; lat: number; lng: number }>(
    "dispatch.searchingOrders",
    `SELECT o.id, r.lat, r.lng FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'searching_courier'
       AND NOT EXISTS (SELECT 1 FROM courier_offers co WHERE co.order_id = o.id AND co.state = 'pending')
     ORDER BY o.ready_at NULLS FIRST, o.id LIMIT 200`,
  );
  if (orders.length === 0) return 0;
  const couriers = await db.read<{ user_id: number; lat: number; lng: number }>(
    "dispatch.freeCouriers",
    `SELECT cs.user_id, cs.lat, cs.lng FROM courier_state cs
     WHERE cs.on_shift AND cs.lat IS NOT NULL AND cs.last_seen_at > now() - interval '90 seconds'
       AND NOT EXISTS (SELECT 1 FROM courier_offers co WHERE co.courier_id = cs.user_id AND co.state = 'pending')
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.courier_id = cs.user_id AND o.status IN ('courier_to_restaurant', 'in_transit'))`,
  );
  if (couriers.length === 0) return 0;
  const refusals = await db.read<{ order_id: string; courier_id: number }>(
    "dispatch.recentRefusals",
    `SELECT order_id, courier_id FROM courier_offers
     WHERE order_id = ANY($1::bigint[]) AND state IN ('declined', 'expired') AND responded_at > now() - make_interval(secs => $2)`,
    [orders.map((o) => o.id), REOFFER_COOLDOWN_SEC],
  );
  const refused = new Set(refusals.map((r) => `${r.order_id}:${r.courier_id}`));
  const taken = new Set<number>();
  const plan: { orderId: string; courierId: number; distance: number }[] = [];
  for (const o of orders) {
    let best: { id: number; d: number } | null = null;
    for (const c of couriers) {
      if (taken.has(c.user_id) || refused.has(`${o.id}:${c.user_id}`)) continue;
      const d = distanceM(o, c);
      if (!best || d < best.d) best = { id: c.user_id, d };
    }
    if (best) {
      taken.add(best.id);
      plan.push({ orderId: o.id, courierId: best.id, distance: Math.round(best.d) });
    }
  }
  if (plan.length === 0) return 0;
  const created = await db.write<{ id: string; order_id: string; courier_id: number; distance_m: number; expires_at: Date }>(
    "courier_offers.create",
    `WITH ins AS (
       INSERT INTO courier_offers (order_id, courier_id, state, distance_m, expires_at)
       SELECT x.order_id, x.courier_id, 'pending', x.distance_m, now() + make_interval(secs => $2)
       FROM jsonb_to_recordset($1::jsonb) AS x(order_id bigint, courier_id int, distance_m int)
       WHERE EXISTS (SELECT 1 FROM orders o WHERE o.id = x.order_id AND o.status = 'searching_courier')
       ON CONFLICT DO NOTHING
       RETURNING id, order_id, courier_id, distance_m, expires_at
     ), ev AS (
       INSERT INTO order_events (order_id, kind, actor_role, reason, instance, details)
       SELECT order_id, 'offer', 'system', 'offered to nearest free courier', $3,
              jsonb_build_object('courierId', courier_id, 'offerId', id, 'distanceM', distance_m) FROM ins
     )
     SELECT * FROM ins`,
    [JSON.stringify(plan.map((p) => ({ order_id: p.orderId, courier_id: p.courierId, distance_m: p.distance }))), config.courierOfferTimeoutMs() / 1000, config.instanceId()],
  );
  for (const c of created) {
    log.info("courier.offer", { offerId: c.id, orderId: c.order_id, courierId: c.courier_id, distanceM: c.distance_m, expiresAt: c.expires_at });
    await publish(`courier:${c.courier_id}`, { type: "offer", offerId: c.id, orderId: c.order_id });
    await publish("ops", { type: "offer", orderId: c.order_id });
  }
  return created.length;
}

export async function acceptOffer(courierId: number, offerId: string): Promise<{ orderId: string }> {
  const res = await db.tx("courier.accept_offer", async (q) => {
    const off = await q.write<{ order_id: string }>(
      "courier_offers.accept",
      `UPDATE courier_offers SET state = 'accepted', responded_at = now()
       WHERE id = $1 AND courier_id = $2 AND state = 'pending' AND expires_at > now() RETURNING order_id`,
      [offerId, courierId],
    );
    const o = off[0];
    if (!o) return null;
    const upd = await transition(q, { orderId: o.order_id, to: "courier_to_restaurant", actor: { role: "courier", id: courierId }, value: courierId, reason: "offer accepted", details: { offerId } });
    if (!upd) throw conflict("OFFER_GONE", "Замовлення вже недоступне");
    return upd;
  }).catch((e: unknown) => {
    if ((e as { code?: string }).code === "23505") throw conflict("ALREADY_BUSY", "У вас уже є активне замовлення");
    throw e;
  });
  if (!res) throw conflict("OFFER_GONE", "Пропозиція вже неактивна (минув час або її відкликано)");
  log.info("courier.offer_accepted", { offerId, orderId: res.id, courierId });
  await announce(res);
  return { orderId: String(res.id) };
}

export async function declineOffer(courierId: number, offerId: string): Promise<void> {
  const rows = await db.write<{ order_id: string }>(
    "courier_offers.decline",
    `WITH x AS (
       UPDATE courier_offers SET state = 'declined', responded_at = now()
       WHERE id = $1 AND courier_id = $2 AND state = 'pending' RETURNING order_id
     ), ev AS (
       INSERT INTO order_events (order_id, kind, actor_role, actor_id, reason, instance, details)
       SELECT order_id, 'offer_declined', 'courier', $2, 'courier declined', $3, jsonb_build_object('offerId', $1::text) FROM x
     )
     SELECT order_id FROM x`,
    [offerId, courierId, config.instanceId()],
  );
  if (rows[0]) {
    log.info("courier.offer_declined", { offerId, orderId: rows[0].order_id, courierId });
    await publish("ops", { type: "offer", orderId: rows[0].order_id });
  }
}
