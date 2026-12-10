import { badRequest } from "../errors";

/**
 * How much to refund when an operator cancels an order. The mode is explicit: a missing or
 * malformed partial amount is a 400, never a silent full refund.
 * Amounts travel as integer kopecks; the UI converts "100 грн" → 10000 with `parseUAH`.
 */
export function cancelRefundFromBody(body: { refund?: unknown; refundAmount?: unknown }): number | undefined {
  switch (body.refund) {
    case "full":
      return undefined; // everything that was paid and not refunded yet
    case "none":
      return 0;
    case "partial":
      return refundAmountFromBody(body.refundAmount);
    default:
      throw badRequest("Оберіть тип повернення: full, partial або none");
  }
}

/** A positive integer number of kopecks (≤ 1 000 000 ₴); anything else is rejected. */
export function refundAmountFromBody(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > 100_000_000) {
    throw badRequest("Некоректна сума повернення — вкажіть суму в гривнях, напр. 100 або 100,50");
  }
  return v;
}
