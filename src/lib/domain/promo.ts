import { db, isUniqueViolation, type Q } from "../db";
import { conflict } from "../errors";

export interface PromoCode {
  code: string;
  title: string;
  kind: "percent" | "fixed";
  value: number;
  first_order_only: boolean;
  max_uses: number | null;
  used_count: number;
  active: boolean;
}

export async function findPromo(code: string): Promise<PromoCode | null> {
  const rows = await db.read<PromoCode>("promo_codes.byCode", "SELECT * FROM promo_codes WHERE code = $1", [code.trim().toUpperCase()]);
  return rows[0] ?? null;
}

export function computeDiscount(p: PromoCode, subtotal: number): number {
  if (p.kind === "percent") return Math.floor((subtotal * p.value) / 100);
  return Math.min(p.value, subtotal);
}

/**
 * Atomically consume one use of a promo code for an order (must run inside the checkout transaction).
 *
 * - limited codes: `used_count < max_uses` is checked and incremented by ONE statement (row lock),
 *   plus a CHECK constraint — exactly N uses even with 300 concurrent buyers on several instances;
 * - first-order codes: the partial unique index `promo_first_order_once` allows only one live
 *   redemption per customer — the second of two simultaneous tabs gets a unique violation;
 * - if the INSERT fails, the UPDATE of the counter in the same statement is rolled back too.
 */
export async function redeemPromo(q: Q, p: { code: string; orderId: string; customerId: number; discount: number }): Promise<void> {
  try {
    const rows = await q.write<{ id: string }>(
      "promo.redeem",
      `WITH pc AS (
         UPDATE promo_codes SET used_count = used_count + 1
         WHERE code = $1 AND active AND (max_uses IS NULL OR used_count < max_uses)
           AND (NOT first_order_only OR NOT EXISTS (
             SELECT 1 FROM orders o WHERE o.customer_id = $3 AND o.id <> $2 AND o.status NOT IN ('payment_failed', 'cancelled')))
         RETURNING code, first_order_only
       )
       INSERT INTO promo_redemptions (code, order_id, customer_id, first_order, discount)
       SELECT code, $2, $3, first_order_only, $4 FROM pc RETURNING id`,
      [p.code, p.orderId, p.customerId, p.discount],
    );
    if (!rows[0]) throw conflict("PROMO_UNAVAILABLE", "Промокод більше недоступний (вичерпано ліміт або це не перше замовлення)");
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict("PROMO_UNAVAILABLE", "Промокод на перше замовлення вже використано в іншому замовленні");
    throw e;
  }
}

/** Return a promo use (cancellation / failed payment). Exactly once thanks to `released_at IS NULL`. */
export async function releasePromo(q: Q, orderId: string | number): Promise<boolean> {
  const rows = await q.write<{ code: string }>(
    "promo.release",
    `WITH pr AS (
       UPDATE promo_redemptions SET released_at = now() WHERE order_id = $1 AND released_at IS NULL RETURNING code
     )
     UPDATE promo_codes p SET used_count = used_count - 1 FROM pr WHERE p.code = pr.code RETURNING p.code`,
    [orderId],
  );
  return rows.length > 0;
}
