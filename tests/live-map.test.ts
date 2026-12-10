import { describe, expect, it } from "vitest";
import { applyOpsEvents, LIVE_FLUSH_MS, LIVE_RELOAD_MIN_MS, type LiveMap, type OpsEvent } from "@/lib/live-map";

const base = (): LiveMap => ({
  at: "2026-12-10T10:00:00Z",
  couriers: [
    { courierId: 401, name: "A", lat: 50.45, lng: 30.52, at: "2026-12-10T10:00:00Z", orderId: null, status: null },
    { courierId: 402, name: "B", lat: 50.46, lng: 30.5, at: "2026-12-10T10:00:00Z", orderId: "7", status: "in_transit" },
  ],
  orders: [
    { id: "7", status: "in_transit", courier_id: 402, delivery_lat: 50.4, delivery_lng: 30.6, restaurant_name: "R", r_lat: 50.45, r_lng: 30.5 },
    { id: "8", status: "searching_courier", courier_id: null, delivery_lat: 50.4, delivery_lng: 30.6, restaurant_name: "R", r_lat: 50.45, r_lng: 30.5 },
  ],
});

/** Regression #14: the support map applies events in place instead of re-fetching everything. */
describe("support live map: incremental updates", () => {
  it("positions and status changes of known entities need no request", () => {
    const events: OpsEvent[] = [
      { type: "pos", courierId: 401, lat: 50.451, lng: 30.521, at: "2026-12-10T10:00:05Z" },
      { type: "pos", courierId: 401, lat: 50.4, lng: 30.4, at: "2026-12-10T10:00:01Z" }, // older point: ignored
      { type: "order", orderId: "8", status: "courier_to_restaurant", courierId: 401 },
      { type: "order", orderId: "7", status: "delivered", courierId: 402 },
      { type: "offer", orderId: "8" },
      { type: "refund", orderId: "3" },
    ];
    const { map, needsReload } = applyOpsEvents(base(), events);
    expect(needsReload).toBe(false);
    expect(map.couriers.find((c) => c.courierId === 401)).toMatchObject({ lat: 50.451, orderId: "8", status: "courier_to_restaurant" });
    expect(map.couriers.find((c) => c.courierId === 402)).toMatchObject({ orderId: null, status: null });
    expect(map.orders.map((o) => o.id)).toEqual(["8"]);
  });

  it("only unknown entities ask for a snapshot", () => {
    expect(applyOpsEvents(base(), [{ type: "order", orderId: "99", status: "accepted", courierId: null }]).needsReload).toBe(true);
    expect(applyOpsEvents(base(), [{ type: "pos", courierId: 999, lat: 1, lng: 1, at: "2026-12-10T10:00:05Z" }]).needsReload).toBe(true);
    expect(applyOpsEvents(base(), [{ type: "courier", courierId: 401 }]).needsReload).toBe(true);
  });

  it("request budget: a stream of events costs at most 1 snapshot per 5 s", () => {
    // 20 couriers × 1 position / 5 s + order events ≈ 5–6 events/s used to mean 5–6 requests/s.
    expect(LIVE_RELOAD_MIN_MS).toBeGreaterThanOrEqual(1000);
    expect(1000 / LIVE_RELOAD_MIN_MS).toBeLessThanOrEqual(0.2);
    expect(LIVE_FLUSH_MS).toBeGreaterThanOrEqual(500);
    expect(LIVE_FLUSH_MS).toBeLessThanOrEqual(1000);
  });
});
