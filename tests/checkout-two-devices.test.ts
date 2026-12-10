import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { setCartItem } from "@/lib/domain/cart";
import { checkout } from "@/lib/domain/checkout";
import { createCustomer, fillCart, firstDish } from "./helpers";

/** Regression #1: one cart, "Pay" on two devices (different idempotency keys) -> 1 order, 1 charge. */
describe("one cart paid from two devices", () => {
  const counts = async (customerId: number) => {
    const [r] = await db.read<{ orders: number; charges: number }>(
      "t",
      `SELECT (SELECT count(*)::int FROM orders WHERE customer_id = $1) AS orders,
              (SELECT count(*)::int FROM pay_charges c JOIN orders o ON c.key = 'order:' || o.id WHERE o.customer_id = $1) AS charges`,
      [customerId],
    );
    return r!;
  };

  it("simultaneous clicks on two devices create one order and one charge", async () => {
    const c = await createCustomer();
    await fillCart(c.id);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID() })),
    );
    expect(new Set(results.map((r) => r.orderId)).size).toBe(1);
    expect(results.filter((r) => !r.replay)).toHaveLength(1);
    expect(await counts(c.id)).toEqual({ orders: 1, charges: 1 });
  });

  it("a late click on the second device after payment lands on the same order", async () => {
    const c = await createCustomer();
    await fillCart(c.id);
    const first = await checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID() });
    expect(first.status).toBe("accepted");
    const late = await checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID() });
    expect(late).toMatchObject({ orderId: first.orderId, replay: true });
    expect(await counts(c.id)).toEqual({ orders: 1, charges: 1 });
  });

  it("after a failed payment the same cart can be paid again (new order)", async () => {
    const c = await createCustomer();
    await fillCart(c.id);
    process.env.PAYMENT_FAIL_RATE = "1";
    let failed;
    try {
      failed = await checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID() });
    } finally {
      process.env.PAYMENT_FAIL_RATE = "0";
    }
    expect(failed.status).toBe("payment_failed");
    const ok = await checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: randomUUID() });
    expect(ok.orderId).not.toBe(failed.orderId);
    expect(ok.status).toBe("accepted");
  });

  it("the cart cannot be edited while it is being paid", async () => {
    const c = await createCustomer();
    await fillCart(c.id);
    const d = await firstDish();
    // Simulate an in-flight payment: order created and cart claimed, charge not finished yet.
    const [o] = await db.write<{ id: string }>(
      "t",
      `INSERT INTO orders (customer_id, restaurant_id, idempotency_key, status, delivery_address, delivery_lat, delivery_lng, customer_phone, subtotal, discount, delivery_fee, total)
       VALUES ($1, 1, $2, 'pending_payment', 'x', 50.45, 30.52, '+380', 100, 0, 4900, 5000) RETURNING id::text`,
      [c.id, randomUUID()],
    );
    await db.write("t", "UPDATE carts SET checkout_order_id = $2 WHERE customer_id = $1", [c.id, o!.id]);
    await expect(setCartItem(c.id, d.id, 5, false)).rejects.toMatchObject({ code: "CHECKOUT_IN_PROGRESS" });
    // Storage-level safety net: a second unpaid order for the same customer is impossible.
    await expect(
      db.write("t", `INSERT INTO orders (customer_id, restaurant_id, idempotency_key, status, delivery_address, delivery_lat, delivery_lng, customer_phone, subtotal, discount, delivery_fee, total)
                     VALUES ($1, 1, $2, 'pending_payment', 'x', 50.45, 30.52, '+380', 100, 0, 4900, 5000)`, [c.id, randomUUID()]),
    ).rejects.toMatchObject({ code: "23505" });
    await db.write("t", "UPDATE orders SET status = 'payment_failed' WHERE id = $1", [o!.id]);
  });
});
