export const ORDER_STATUSES = [
  "pending_payment",
  "payment_failed",
  "accepted",
  "cooking",
  "searching_courier",
  "courier_to_restaurant",
  "in_transit",
  "delivered",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type ActorRole = "customer" | "restaurant" | "courier" | "operator" | "system";

export const STATUS_LABEL: Record<OrderStatus, string> = {
  pending_payment: "Очікує оплати",
  payment_failed: "Оплата не пройшла",
  accepted: "Прийнято",
  cooking: "Готується",
  searching_courier: "Шукаємо кур'єра",
  courier_to_restaurant: "Кур'єр їде в ресторан",
  in_transit: "В дорозі",
  delivered: "Доставлено",
  cancelled: "Скасовано",
};

/** The main happy path shown on the tracking page. */
export const HAPPY_PATH: OrderStatus[] = ["accepted", "cooking", "searching_courier", "courier_to_restaurant", "in_transit", "delivered"];

export const ACTIVE_COURIER_STATUSES: OrderStatus[] = ["courier_to_restaurant", "in_transit"];
export const TERMINAL_STATUSES: OrderStatus[] = ["delivered", "cancelled", "payment_failed"];

/**
 * The only allowed transitions and who may perform them. Enforced on the server by
 * `transition()` (compare-and-set on the current status), never by the UI.
 */
export const TRANSITIONS: { from: OrderStatus; to: OrderStatus; actors: ActorRole[] }[] = [
  { from: "pending_payment", to: "accepted", actors: ["system"] },
  { from: "pending_payment", to: "payment_failed", actors: ["system"] },
  { from: "accepted", to: "cooking", actors: ["restaurant"] },
  { from: "accepted", to: "cancelled", actors: ["restaurant", "system", "customer", "operator"] },
  { from: "cooking", to: "searching_courier", actors: ["restaurant"] },
  { from: "cooking", to: "cancelled", actors: ["operator"] },
  { from: "searching_courier", to: "courier_to_restaurant", actors: ["courier"] },
  { from: "searching_courier", to: "cancelled", actors: ["operator"] },
  { from: "courier_to_restaurant", to: "in_transit", actors: ["courier"] },
  { from: "courier_to_restaurant", to: "cancelled", actors: ["operator"] },
  { from: "in_transit", to: "delivered", actors: ["courier"] },
  { from: "in_transit", to: "cancelled", actors: ["operator"] },
];

export function allowedFrom(to: OrderStatus, actor: ActorRole): OrderStatus[] {
  return TRANSITIONS.filter((t) => t.to === to && t.actors.includes(actor)).map((t) => t.from);
}

export const CANCEL_REASON_LABEL: Record<string, string> = {
  restaurant_timeout: "Ресторан не відповів за 3 хвилини",
  restaurant_rejected: "Ресторан відхилив замовлення",
  customer_request: "Скасовано клієнтом",
};

export function cancelReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "";
  if (CANCEL_REASON_LABEL[reason]) return CANCEL_REASON_LABEL[reason];
  if (reason.startsWith("restaurant_rejected:")) return `Ресторан відхилив: ${reason.slice(20).trim()}`;
  if (reason.startsWith("operator:")) return `Підтримка: ${reason.slice(9).trim()}`;
  return reason;
}
