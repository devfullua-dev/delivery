import { randomUUID } from "node:crypto";
import { db, pool } from "@/lib/db";
import { setCartItem } from "@/lib/domain/cart";
import { checkout, type CheckoutResult } from "@/lib/domain/checkout";
import { kitchenAccept, kitchenReady } from "@/lib/domain/kitchen";
import type { Viewer } from "@/lib/session";

let nextId = 10_000 + Math.floor(Math.random() * 1000) * 100;

/** Restaurant 1 is open 24/7 (seed rule) and its centre lies inside its own delivery zone. */
export const R1 = 1;

export async function createCustomer(restaurantId = R1): Promise<{ id: number; addressId: number; viewer: Viewer }> {
  const id = nextId++;
  await db.write("test.user", "INSERT INTO users (id, role, name, phone) VALUES ($1, 'customer', $2, $3)", [id, `Test ${id}`, `+380990${id}`]);
  const rows = await db.write<{ id: number }>(
    "test.addr",
    `INSERT INTO customer_addresses (id, user_id, label, street, lat, lng)
     SELECT $1, $1, 'Дім', 'вул. Тестова, 1', lat, lng FROM restaurants WHERE id = $2 RETURNING id`,
    [id, restaurantId],
  );
  return { id, addressId: rows[0]!.id, viewer: { id, role: "customer", name: `Test ${id}`, restaurantId: null } };
}

export async function firstDish(restaurantId = R1): Promise<{ id: number; price: number }> {
  const rows = await db.read<{ id: number; price: number }>("test.dish", "SELECT id, price FROM dishes WHERE restaurant_id = $1 AND NOT is_stopped ORDER BY id LIMIT 1", [restaurantId]);
  return rows[0]!;
}

export async function fillCart(customerId: number, restaurantId = R1, qty = 2): Promise<void> {
  const d = await firstDish(restaurantId);
  await setCartItem(customerId, d.id, qty, true);
}

export async function placeOrder(c: { id: number; addressId: number }, opts: { promo?: string; key?: string; restaurantId?: number } = {}): Promise<CheckoutResult> {
  await fillCart(c.id, opts.restaurantId ?? R1);
  return checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: opts.key ?? randomUUID(), promoCode: opts.promo ?? null });
}

export function restaurantViewer(restaurantId = R1): Viewer {
  return { id: 500 + restaurantId, role: "restaurant", name: "Kitchen", restaurantId };
}

export async function toSearching(orderId: string, restaurantId = R1): Promise<void> {
  await kitchenAccept(restaurantId, 500 + restaurantId, orderId);
  await kitchenReady(restaurantId, 500 + restaurantId, orderId);
}

export async function createPromo(code: string, opts: { kind?: "percent" | "fixed"; value?: number; maxUses?: number | null; firstOrder?: boolean } = {}): Promise<void> {
  await db.write(
    "test.promo",
    "INSERT INTO promo_codes (code, title, kind, value, first_order_only, max_uses) VALUES ($1, $1, $2, $3, $4, $5)",
    [code, opts.kind ?? "fixed", opts.value ?? 20000, opts.firstOrder ?? false, opts.maxUses === undefined ? 100 : opts.maxUses],
  );
}

/** Put couriers on shift at given positions; everyone else goes off shift (isolates dispatch tests). */
export async function setCouriers(list: { id: number; lat: number; lng: number }[]): Promise<void> {
  await db.write("test.couriers_off", "UPDATE courier_state SET on_shift = false");
  await db.write("test.offers_clear", "UPDATE courier_offers SET state = 'withdrawn' WHERE state = 'pending'");
  await db.write("test.searching_clear", "UPDATE orders SET status = 'cancelled', cancel_reason = 'test cleanup' WHERE status IN ('searching_courier', 'courier_to_restaurant', 'in_transit')");
  for (const c of list) {
    await db.write("test.courier_on", "UPDATE courier_state SET on_shift = true, lat = $2, lng = $3, position_at = now(), last_seen_at = now() WHERE user_id = $1", [c.id, c.lat, c.lng]);
  }
}

export async function restaurantPos(restaurantId = R1): Promise<{ lat: number; lng: number }> {
  const rows = await db.read<{ lat: number; lng: number }>("test.rpos", "SELECT lat, lng FROM restaurants WHERE id = $1", [restaurantId]);
  return rows[0]!;
}

export async function closePools(): Promise<void> {
  await pool().end().catch(() => undefined);
  (globalThis as { __deliveryPool?: unknown }).__deliveryPool = undefined;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until every refund job of the order is done (the cancel path also kicks processing asynchronously). */
export async function drainRefunds(orderId: string, timeoutMs = 5000): Promise<void> {
  const { processRefundJobs } = await import("@/lib/domain/refunds");
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [p] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM refund_jobs WHERE order_id = $1 AND status = 'pending'", [orderId]);
    if (p!.n === 0) return;
    await db.write("t", "UPDATE refund_jobs SET next_attempt_at = now() WHERE order_id = $1 AND status = 'pending' AND next_attempt_at > now() + interval '15 seconds'", [orderId]);
    await processRefundJobs(50);
    await sleep(50);
  }
  throw new Error("refunds not drained");
}

/** Drive a placed order all the way to "delivered" through the real domain functions. */
export async function deliverOrder(orderId: string, courierId = 424, restaurantId = R1): Promise<void> {
  const { createOffers, acceptOffer } = await import("@/lib/domain/dispatch");
  const { applyCourierAction } = await import("@/lib/domain/courier");
  await setCouriers([{ id: courierId, ...(await restaurantPos(restaurantId)) }]);
  await toSearching(orderId, restaurantId);
  await createOffers();
  const [off] = await db.read<{ id: string }>("test.offer", "SELECT id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [orderId]);
  await acceptOffer(courierId, off!.id);
  await applyCourierAction(courierId, { id: randomUUID(), orderId, kind: "pickup", clientAt: new Date() });
  await applyCourierAction(courierId, { id: randomUUID(), orderId, kind: "deliver", clientAt: new Date(), photo: "p.jpg" });
}
