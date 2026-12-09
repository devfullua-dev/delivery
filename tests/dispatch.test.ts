import { afterEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { acceptOffer, createOffers, declineOffer, expireOffers } from "@/lib/domain/dispatch";
import { createCustomer, placeOrder, restaurantPos, setCouriers, sleep, toSearching } from "./helpers";

afterEach(() => {
  process.env.COURIER_OFFER_TIMEOUT_MS = "30000";
});

async function pendingOffer(orderId: string) {
  const rows = await db.read<{ id: string; courier_id: number }>("t", "SELECT id, courier_id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [orderId]);
  return rows[0] ?? null;
}

async function readyOrder(): Promise<string> {
  const c = await createCustomer();
  const o = await placeOrder(c);
  await toSearching(o.orderId);
  return o.orderId;
}

describe("courier dispatch", () => {
  it("offers to the nearest free courier; on decline goes to the next nearest", async () => {
    const r = await restaurantPos();
    await setCouriers([
      { id: 421, lat: r.lat + 0.001, lng: r.lng },
      { id: 422, lat: r.lat + 0.01, lng: r.lng },
    ]);
    const orderId = await readyOrder();
    await createOffers();
    const first = await pendingOffer(orderId);
    expect(first?.courier_id).toBe(421);
    await declineOffer(421, first!.id);
    await createOffers();
    const second = await pendingOffer(orderId);
    expect(second?.courier_id).toBe(422);
    await acceptOffer(422, second!.id);
    const [o] = await db.read<{ status: string; courier_id: number }>("t", "SELECT status, courier_id FROM orders WHERE id = $1", [orderId]);
    expect(o).toMatchObject({ status: "courier_to_restaurant", courier_id: 422 });
  });

  it("an unanswered offer expires after the timeout and moves on", async () => {
    process.env.COURIER_OFFER_TIMEOUT_MS = "300";
    const r = await restaurantPos();
    await setCouriers([
      { id: 423, lat: r.lat, lng: r.lng },
      { id: 424, lat: r.lat + 0.02, lng: r.lng },
    ]);
    const orderId = await readyOrder();
    await createOffers();
    const first = await pendingOffer(orderId);
    expect(first?.courier_id).toBe(423);
    await sleep(400);
    await expect(acceptOffer(423, first!.id)).rejects.toMatchObject({ code: "OFFER_GONE" }); // too late
    const expired = await Promise.all([expireOffers(), expireOffers()]);
    expect(expired.reduce((a, b) => a + b, 0)).toBe(1); // fired exactly once
    await createOffers();
    expect((await pendingOffer(orderId))?.courier_id).toBe(424);
  });

  it("a courier never gets two live offers; two orders + one courier => one offer", async () => {
    const r = await restaurantPos();
    await setCouriers([{ id: 425, lat: r.lat, lng: r.lng }]);
    const a = await readyOrder();
    const b = await readyOrder();
    await Promise.all([createOffers(), createOffers(), createOffers()]);
    const offers = await db.read<{ order_id: string }>("t", "SELECT order_id FROM courier_offers WHERE courier_id = 425 AND state = 'pending'");
    expect(offers).toHaveLength(1);
    expect([a, b]).toContain(offers[0]!.order_id);
  });

  it("an order never has two couriers: concurrent accepts of stale offers", async () => {
    const r = await restaurantPos();
    await setCouriers([{ id: 426, lat: r.lat, lng: r.lng }, { id: 427, lat: r.lat + 0.03, lng: r.lng }]);
    const orderId = await readyOrder();
    await createOffers();
    const off = await pendingOffer(orderId);
    // Forge a second (illegal) offer for another courier — the unique index refuses it.
    await expect(db.write("t", "INSERT INTO courier_offers (order_id, courier_id, state, distance_m, expires_at) VALUES ($1, 427, 'pending', 1, now() + interval '30 seconds')", [orderId])).rejects.toMatchObject({ code: "23505" });
    const res = await Promise.allSettled([acceptOffer(off!.courier_id, off!.id), acceptOffer(off!.courier_id, off!.id), acceptOffer(427, off!.id)]);
    expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const [o] = await db.read<{ courier_id: number }>("t", "SELECT courier_id FROM orders WHERE id = $1", [orderId]);
    expect(o!.courier_id).toBe(off!.courier_id);
  });
});
