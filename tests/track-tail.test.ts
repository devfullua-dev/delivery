import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { applyCourierAction, recordLocations } from "@/lib/domain/courier";
import { acceptOffer, createOffers } from "@/lib/domain/dispatch";
import { createCustomer, placeOrder, restaurantPos, setCouriers, toSearching } from "./helpers";

const COURIER = 428;
const iso = (ms: number) => new Date(ms).toISOString();

async function trackOf(orderId: string) {
  return db.read<{ recorded_at: Date }>("t", "SELECT recorded_at FROM courier_track WHERE order_id = $1 ORDER BY recorded_at", [orderId]);
}

/** Regression #17: offline points recorded AFTER delivery must not stay in the delivered order's track. */
describe("delivery track ends at the real delivery time", () => {
  it("offline batch sent before the deliver action: tail is cut when the action lands", async () => {
    const o = await placeOrder(await createCustomer());
    await setCouriers([{ id: COURIER, ...(await restaurantPos()) }]);
    await toSearching(o.orderId);
    await createOffers();
    const [off] = await db.read<{ id: string }>("t", "SELECT id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [o.orderId]);
    await acceptOffer(COURIER, off!.id);
    await applyCourierAction(COURIER, { id: randomUUID(), orderId: o.orderId, kind: "pickup", clientAt: new Date() });

    // Courier goes offline: 3 points during the ride, delivers at T, then 3 more points after it.
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 400));
    const T = t0 + 200;
    const during = [50, 100, 150].map((d, i) => ({ lat: 50.45, lng: 30.52 + i / 1000, recordedAt: iso(t0 + d) }));
    const after = [250, 300, 350].map((d, i) => ({ lat: 50.46, lng: 30.6 + i / 1000, recordedAt: iso(t0 + d) }));
    // Network back: the app sends the track first (as sync.ts does), then the "delivered" action with clientAt = T.
    await recordLocations(COURIER, [...during, ...after]);
    expect((await trackOf(o.orderId)).length).toBeGreaterThanOrEqual(6); // the bug: all 6 attached to the order
    await applyCourierAction(COURIER, { id: randomUUID(), orderId: o.orderId, kind: "deliver", clientAt: new Date(T), photo: "p.jpg" });

    const track = await trackOf(o.orderId);
    const [ord] = await db.read<{ delivered_at: Date }>("t", "SELECT delivered_at FROM orders WHERE id = $1", [o.orderId]);
    expect(track.length).toBeGreaterThanOrEqual(3);
    expect(track.every((p) => p.recorded_at.getTime() <= ord!.delivered_at.getTime())).toBe(true);
    // ...the tail is still stored for the courier (not lost), just not in this order's track.
    const [{ n }] = (await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM courier_track WHERE courier_id = $1 AND recorded_at > $2 AND recorded_at <= $3 AND order_id IS NULL", [COURIER, ord!.delivered_at, new Date(t0 + 350)])) as [{ n: number }];
    expect(n).toBe(3);
  });

  it("points that arrive after the deliver action are attributed by recording time (no holes, no tail)", async () => {
    const o = await placeOrder(await createCustomer());
    await setCouriers([{ id: COURIER, ...(await restaurantPos()) }]);
    await toSearching(o.orderId);
    await createOffers();
    const [off] = await db.read<{ id: string }>("t", "SELECT id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [o.orderId]);
    await acceptOffer(COURIER, off!.id);
    await applyCourierAction(COURIER, { id: randomUUID(), orderId: o.orderId, kind: "pickup", clientAt: new Date() });
    const before = Date.now();
    await new Promise((r) => setTimeout(r, 50));
    const deliveredAt = new Date();
    await applyCourierAction(COURIER, { id: randomUUID(), orderId: o.orderId, kind: "deliver", clientAt: deliveredAt, photo: "p.jpg" });
    // Late batch: one point during the ride, one after delivery.
    await recordLocations(COURIER, [
      { lat: 50.45, lng: 30.52, recordedAt: iso(before + 10) },
      { lat: 50.47, lng: 30.62, recordedAt: iso(deliveredAt.getTime() + 20) },
    ]);
    const track = await trackOf(o.orderId);
    expect(track.map((p) => p.recorded_at.getTime())).toEqual([before + 10]);
  });

  // The phone clock is 10 min behind (holes: the real track was cut) or ahead (tail: the future time
  // was clamped to "now"). Points AND the deliver action are corrected by the same sentAt rule.
  it.each([
    ["behind", -10 * 60_000],
    ["ahead", 10 * 60_000],
  ])("phone clock %s: no holes and no tail after delivery", async (_name, skew) => {
    const o = await placeOrder(await createCustomer());
    await setCouriers([{ id: COURIER, ...(await restaurantPos()) }]);
    await toSearching(o.orderId);
    await createOffers();
    const [off] = await db.read<{ id: string }>("t", "SELECT id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [o.orderId]);
    await acceptOffer(COURIER, off!.id);
    await applyCourierAction(COURIER, { id: randomUUID(), orderId: o.orderId, kind: "pickup", clientAt: new Date() });

    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 400));
    const phone = (realMs: number) => iso(realMs + skew); // what the phone's clock says
    const during = [50, 100, 150].map((d, i) => ({ lat: 50.45, lng: 30.52 + i / 1000, recordedAt: phone(t0 + d) }));
    const after = [250, 300, 350].map((d, i) => ({ lat: 50.46, lng: 30.6 + i / 1000, recordedAt: phone(t0 + d) }));
    await recordLocations(COURIER, [...during, ...after], { sentAt: phone(Date.now()) });
    // The app measured server − device on GET /api/courier/clock.
    await applyCourierAction(COURIER, { id: randomUUID(), orderId: o.orderId, kind: "deliver", clientAt: new Date(t0 + 200 + skew), clockOffsetMs: -skew, photo: "p.jpg" });

    const [ord] = await db.read<{ delivered_at: Date }>("t", "SELECT delivered_at FROM orders WHERE id = $1", [o.orderId]);
    expect(Math.abs(ord!.delivered_at.getTime() - (t0 + 200))).toBeLessThan(1500); // real delivery time
    const track = await trackOf(o.orderId);
    const inRide = track.filter((p) => p.recorded_at.getTime() <= t0 + 200 + 1500);
    expect(inRide.length).toBe(track.length); // no tail
    expect(track.length).toBeGreaterThanOrEqual(3); // no holes: the 3 ride points stay
  });

  it("a slow photo upload is not mistaken for clock skew", async () => {
    const o = await placeOrder(await createCustomer());
    await setCouriers([{ id: COURIER, ...(await restaurantPos()) }]);
    await toSearching(o.orderId);
    await createOffers();
    const [off] = await db.read<{ id: string }>("t", "SELECT id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [o.orderId]);
    await acceptOffer(COURIER, off!.id);
    await applyCourierAction(COURIER, { id: randomUUID(), orderId: o.orderId, kind: "pickup", clientAt: new Date() });
    // Correct phone clock; the 5 MB photo took 15 s to upload, so sentAt is 15 s old on arrival.
    const deliveredAt = new Date(Date.now() - 20_000);
    await applyCourierAction(COURIER, { id: randomUUID(), orderId: o.orderId, kind: "deliver", clientAt: deliveredAt, clockOffsetMs: 40, sentAt: iso(Date.now() - 15_000), photo: "p.jpg" });
    const [ord] = await db.read<{ delivered_at: Date }>("t", "SELECT delivered_at FROM orders WHERE id = $1", [o.orderId]);
    expect(ord!.delivered_at.getTime()).toBe(deliveredAt.getTime());
  });
});
