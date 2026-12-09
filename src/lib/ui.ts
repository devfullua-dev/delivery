import type { OrderStatus } from "./domain/status";

const CUISINE_COLORS: Record<string, string> = {
  "Українська": "#c0392b", "Італійська": "#2e7d4f", "Піца": "#e4572e", "Японська": "#8e44ad", "Грузинська": "#b9770e",
  "Бургери": "#a04000", "Азійська": "#d35400", "Мексиканська": "#16a085", "Веганська": "#27ae60", "Десерти": "#d63384",
};
export const cuisineColor = (c: string) => CUISINE_COLORS[c] ?? "#6b655c";

export function statusBadgeClass(s: OrderStatus): string {
  if (s === "delivered") return "badge badge-ok";
  if (s === "cancelled" || s === "payment_failed") return "badge badge-danger";
  if (s === "pending_payment" || s === "accepted") return "badge badge-warn";
  return "badge badge-info";
}

export function fmtTime(iso: string | Date | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Europe/Kyiv" });
}
export function fmtDateTime(iso: string | Date | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("uk-UA", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Europe/Kyiv" });
}
