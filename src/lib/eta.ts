import { travelSeconds, type LatLng } from "./geo";
import type { OrderStatus } from "./domain/status";

const COURIER_SEARCH_SEC = 4 * 60;
const PICKUP_SEC = 2 * 60;

/** Estimated arrival time (ms epoch), recomputed on every courier position update. */
export function estimateArrival(p: {
  status: OrderStatus;
  now: number;
  restaurant: LatLng;
  destination: LatLng | null;
  prepMinutes: number;
  acceptedAt: string | null;
  createdAt: string;
  courier: LatLng | null;
}): number | null {
  if (!p.destination) return null;
  const leg2 = travelSeconds(p.restaurant, p.destination);
  const prepEnd = (p.acceptedAt ? Date.parse(p.acceptedAt) : p.now + 60_000) + p.prepMinutes * 60_000;
  switch (p.status) {
    case "pending_payment":
    case "accepted":
      return p.now + 60_000 + p.prepMinutes * 60_000 + (COURIER_SEARCH_SEC + PICKUP_SEC + leg2) * 1000;
    case "cooking":
      return Math.max(prepEnd, p.now) + (COURIER_SEARCH_SEC + PICKUP_SEC + leg2) * 1000;
    case "searching_courier":
      return p.now + (COURIER_SEARCH_SEC + PICKUP_SEC + leg2) * 1000;
    case "courier_to_restaurant": {
      const leg1 = p.courier ? travelSeconds(p.courier, p.restaurant) : COURIER_SEARCH_SEC;
      return p.now + (leg1 + PICKUP_SEC + leg2) * 1000;
    }
    case "in_transit":
      return p.now + (p.courier ? travelSeconds(p.courier, p.destination) : leg2) * 1000;
    default:
      return null;
  }
}
