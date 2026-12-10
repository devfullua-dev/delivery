import type { CourierState } from "@/lib/domain/courier";

/**
 * What the courier sees = last known server state + actions still waiting in the outbox.
 * A server answer that was in flight when the courier went offline must not "undo" a queued
 * pickup/deliver (the UI would revert to "Забрав" — disabled, because the pickup is queued —
 * and the courier could never mark the order delivered).
 */
export function withPendingActions(s: CourierState | null, pending: { orderId: string; kind: "pickup" | "deliver" }[]): CourierState | null {
  const order = s?.activeOrder;
  if (!s || !order) return s;
  const mine = pending.filter((p) => p.orderId === order.id);
  if (mine.some((p) => p.kind === "deliver")) return { ...s, activeOrder: null };
  if (mine.some((p) => p.kind === "pickup") && order.status === "courier_to_restaurant") return { ...s, activeOrder: { ...order, status: "in_transit" } };
  return s;
}
