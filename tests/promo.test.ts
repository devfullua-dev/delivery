import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { setCartItem } from "@/lib/domain/cart";
import { cancelOrder } from "@/lib/domain/cancel";
import { checkout } from "@/lib/domain/checkout";
import { AppError } from "@/lib/errors";
import { createCustomer, createPromo, fillCart, firstDish, placeOrder } from "./helpers";

describe("promo codes under concurrency", () => {
  it("a limited code is used exactly max_uses times when many customers check out at once", async () => {
    await createPromo("T-LIMIT-5", { maxUses: 5, value: 5000 });
    const customers = await Promise.all(Array.from({ length: 25 }, () => createCustomer()));
    const results = await Promise.allSettled(customers.map((c) => placeOrder(c, { promo: "T-LIMIT-5" })));
    const ok = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(5);
    expect(rejected.every((r) => r.reason instanceof AppError && r.reason.code === "PROMO_UNAVAILABLE")).toBe(true);
    const [code] = await db.read<{ used_count: number }>("t", "SELECT used_count FROM promo_codes WHERE code = 'T-LIMIT-5'");
    const [red] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM promo_redemptions WHERE code = 'T-LIMIT-5' AND released_at IS NULL");
    expect(code!.used_count).toBe(5);
    expect(red!.n).toBe(5);
  });

  it("first-order code applies once even when two tabs check out simultaneously", async () => {
    const c = await createCustomer();
    await fillCart(c.id);
    const [a, b] = await Promise.allSettled([
      checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID(), promoCode: "FIRST20" }),
      checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID(), promoCode: "FIRST20" }),
    ]);
    // One cart => one order (the second tab joins it), and the code is redeemed exactly once.
    const ids = [a, b].map((r) => (r.status === "fulfilled" ? r.value.orderId : null));
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    const [n] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM promo_redemptions WHERE customer_id = $1 AND released_at IS NULL", [c.id]);
    expect(n!.n).toBe(1);
  });

  it("first-order code is rejected for a customer who already has an order", async () => {
    const c = await createCustomer();
    await placeOrder(c);
    await expect(placeOrder(c, { promo: "FIRST20" })).rejects.toMatchObject({ code: "PROMO_UNAVAILABLE" });
  });

  it("cancelling an order returns the promo use", async () => {
    await createPromo("T-ONE", { maxUses: 1, value: 3000 });
    const c1 = await createCustomer();
    const c2 = await createCustomer();
    const o = await placeOrder(c1, { promo: "T-ONE" });
    expect(o.discount).toBe(3000);
    await expect(placeOrder(c2, { promo: "T-ONE" })).rejects.toMatchObject({ code: "PROMO_UNAVAILABLE" });
    await cancelOrder({ orderId: o.orderId, actor: { role: "customer", id: c1.id }, reason: "customer_request", guardCustomerId: c1.id });
    const [code] = await db.read<{ used_count: number }>("t", "SELECT used_count FROM promo_codes WHERE code = 'T-ONE'");
    expect(code!.used_count).toBe(0);
    const again = await placeOrder(c2, { promo: "T-ONE" });
    expect(again.discount).toBe(3000);
  });

  it("stopped dish and changed price block checkout", async () => {
    const c = await createCustomer();
    const d = await firstDish();
    await setCartItem(c.id, d.id, 1, true);
    await db.write("t", "UPDATE dishes SET price = price + 1000 WHERE id = $1", [d.id]);
    await expect(checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    await db.write("t", "UPDATE dishes SET price = price - 1000, is_stopped = true WHERE id = $1", [d.id]);
    await expect(checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "DISH_STOPPED" });
    await db.write("t", "UPDATE dishes SET is_stopped = false WHERE id = $1", [d.id]);
  });
});
