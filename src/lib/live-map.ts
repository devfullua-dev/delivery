import type { OrderStatus } from "./domain/status";

/** State of the support live map (as returned by /api/support/live). */
export interface LiveMap {
  couriers: { courierId: number; name: string; lat: number; lng: number; at: string; orderId: string | null; status: OrderStatus | null }[];
  orders: { id: string; status: OrderStatus; courier_id: number | null; delivery_lat: number; delivery_lng: number; restaurant_name: string; r_lat: number; r_lng: number }[];
  at: string;
}

export type OpsEvent =
  | { type: "pos"; courierId: number; lat: number; lng: number; at: string }
  | { type: "order"; orderId: string; status: OrderStatus; courierId: number | null }
  | { type: string; [k: string]: unknown };

const ACTIVE = new Set<OrderStatus>(["accepted", "cooking", "searching_courier", "courier_to_restaurant", "in_transit"]);
const WITH_COURIER = new Set<OrderStatus>(["courier_to_restaurant", "in_transit"]);

function isPos(e: OpsEvent): e is Extract<OpsEvent, { type: "pos" }> {
  return e.type === "pos" && typeof e.courierId === "number" && typeof e.lat === "number" && typeof e.lng === "number" && typeof e.at === "string";
}
function isOrder(e: OpsEvent): e is Extract<OpsEvent, { type: "order" }> {
  return e.type === "order" && typeof e.orderId === "string" && typeof e.status === "string";
}

/**
 * Apply a batch of live events to the map IN MEMORY. Only what cannot be derived from the events
 * (a brand-new order or courier: we don't know its coordinates / name) asks for a full reload.
 * Events that do not change the map (offers, refunds, conflicts) are ignored.
 */
export function applyOpsEvents(map: LiveMap, events: OpsEvent[]): { map: LiveMap; needsReload: boolean } {
  let needsReload = false;
  const couriers = new Map(map.couriers.map((c) => [c.courierId, c]));
  const orders = new Map(map.orders.map((o) => [o.id, o]));
  for (const e of events) {
    if (isPos(e)) {
      const c = couriers.get(e.courierId);
      if (!c) needsReload = true; // came on shift: name unknown
      else if (Date.parse(e.at) >= Date.parse(c.at)) couriers.set(e.courierId, { ...c, lat: e.lat, lng: e.lng, at: e.at });
    } else if (isOrder(e)) {
      const o = orders.get(e.orderId);
      if (!ACTIVE.has(e.status)) orders.delete(e.orderId);
      else if (o) orders.set(e.orderId, { ...o, status: e.status, courier_id: e.courierId ?? o.courier_id });
      else needsReload = true; // new order: coordinates unknown
      const cid = e.courierId ?? o?.courier_id ?? null;
      const c = cid !== null ? couriers.get(cid) : undefined;
      if (c) couriers.set(c.courierId, WITH_COURIER.has(e.status) ? { ...c, orderId: e.orderId, status: e.status } : c.orderId === e.orderId ? { ...c, orderId: null, status: null } : c);
    } else if (e.type === "courier") {
      needsReload = true; // shift started / ended
    }
  }
  return { map: { ...map, couriers: [...couriers.values()], orders: [...orders.values()] }, needsReload };
}

/** Batching: events are applied at most this often (one render), full reloads at most this often. */
export const LIVE_FLUSH_MS = 750;
export const LIVE_RELOAD_MIN_MS = 5000;
