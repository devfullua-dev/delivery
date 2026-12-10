import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { cancelOrder } from "@/lib/domain/cancel";
import { applyCourierAction, recordLocations } from "@/lib/domain/courier";
import { acceptOffer, createOffers } from "@/lib/domain/dispatch";
import { createCustomer, placeOrder, restaurantPos, setCouriers, toSearching } from "./helpers";

async function assignedOrder(courierId: number): Promise<string> {
  const r = await restaurantPos();
  await setCouriers([{ id: courierId, lat: r.lat, lng: r.lng }]);
  const c = await createCustomer();
  const o = await placeOrder(c);
  await toSearching(o.orderId);
  await createOffers();
  const [off] = await db.read<{ id: string }>("t", "SELECT id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [o.orderId]);
  await acceptOffer(courierId, off!.id);
  return o.orderId;
}

describe("offline courier actions", () => {
  it("queued actions applied in order, each exactly once, re-sends are replays", async () => {
    const orderId = await assignedOrder(428);
    const t0 = Date.now() - 60_000; // performed offline a minute ago
    const pickup = { id: randomUUID(), orderId, kind: "pickup" as const, clientAt: new Date(t0) };
    const deliver = { id: randomUUID(), orderId, kind: "deliver" as const, clientAt: new Date(t0 + 30_000), photo: "test.jpg" };
    const p1 = await applyCourierAction(428, pickup);
    const p2 = await applyCourierAction(428, pickup); // network dropped before the response => resent
    const [d1, d2] = await Promise.all([applyCourierAction(428, deliver), applyCourierAction(428, deliver)]);
    expect(p1).toMatchObject({ result: "applied", replay: false });
    expect(p2).toMatchObject({ result: "applied", replay: true });
    expect([d1, d2].map((d) => d.result)).toEqual(["applied", "applied"]);
    const ev = await db.read<{ to_status: string; client_at: Date | null }>("t", "SELECT to_status, client_at FROM order_events WHERE order_id = $1 AND to_status IN ('in_transit', 'delivered') ORDER BY id", [orderId]);
    expect(ev.map((e) => e.to_status)).toEqual(["in_transit", "delivered"]);
    expect(ev[0]!.client_at?.getTime()).toBe(t0); // action time preserved next to server receive time
  });

  it("deliver after the order was cancelled while offline => conflict, order stays cancelled", async () => {
    const orderId = await assignedOrder(429);
    await applyCourierAction(429, { id: randomUUID(), orderId, kind: "pickup", clientAt: new Date() });
    await cancelOrder({ orderId, actor: { role: "operator", id: 1 }, reason: "operator: клієнт скасував телефоном" });
    const res = await applyCourierAction(429, { id: randomUUID(), orderId, kind: "deliver", clientAt: new Date(), photo: "x.jpg" });
    expect(res.result).toBe("conflict");
    expect(res.message).toMatch(/скасовано/);
    const [o] = await db.read<{ status: string }>("t", "SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(o!.status).toBe("cancelled");
  });

  it("deliver before pickup is refused (order of actions matters)", async () => {
    const orderId = await assignedOrder(430);
    const res = await applyCourierAction(430, { id: randomUUID(), orderId, kind: "deliver", clientAt: new Date(), photo: "y.jpg" });
    expect(res.result).toBe("conflict");
  });

  it("offline track batch is stored without gaps or duplicates", async () => {
    const orderId = await assignedOrder(421);
    // The courier took the order 2 minutes ago and rode offline for the last minute.
    await db.write("t", "UPDATE orders SET courier_assigned_at = now() - interval '2 minutes' WHERE id = $1", [orderId]);
    const base = Date.now() - 60_000;
    const pts = Array.from({ length: 12 }, (_, i) => ({ lat: 50.45 + i * 0.0001, lng: 30.5, at: new Date(base + i * 5000).toISOString() }));
    await recordLocations(421, pts.slice(0, 8));
    await recordLocations(421, pts); // resend overlapping batch
    const [n] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM courier_track WHERE courier_id = 421 AND order_id = $1", [orderId]);
    expect(n!.n).toBe(12);
  });
});
