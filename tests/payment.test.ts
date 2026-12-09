import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { cancelOrder, operatorRefund } from "@/lib/domain/cancel";
import { checkout } from "@/lib/domain/checkout";
import { kitchenOrders } from "@/lib/domain/kitchen";
import { refund } from "@/lib/domain/payment-gateway";
import { processRefundJobs } from "@/lib/domain/refunds";
import { createCustomer, createPromo, drainRefunds, fillCart, placeOrder, R1 } from "./helpers";

afterEach(() => {
  process.env.PAYMENT_FAIL_RATE = "0";
});

describe("payment idempotency", () => {
  it("double click with the same key creates one order and one charge", async () => {
    const c = await createCustomer();
    await fillCart(c.id);
    const key = randomUUID();
    const res = await Promise.all(Array.from({ length: 4 }, () => checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: key })));
    const ids = new Set(res.map((r) => r.orderId));
    expect(ids.size).toBe(1);
    const [orders] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM orders WHERE customer_id = $1", [c.id]);
    const [charges] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM pay_charges WHERE order_id = $1", [res[0]!.orderId]);
    expect(orders!.n).toBe(1);
    expect(charges!.n).toBe(1);
    const final = await checkout({ customerId: c.id, addressId: c.addressId, idempotencyKey: key }); // retry after a "dropped connection"
    expect(final.orderId).toBe(res[0]!.orderId);
    expect(final.replay).toBe(true);
    expect(final.status).toBe("accepted");
  });

  it("failed payment never reaches the restaurant and releases the promo", async () => {
    await createPromo("T-PAYFAIL", { maxUses: 10 });
    process.env.PAYMENT_FAIL_RATE = "1";
    const c = await createCustomer();
    const o = await placeOrder(c, { promo: "T-PAYFAIL" });
    expect(o.status).toBe("payment_failed");
    const k = await kitchenOrders(R1);
    expect(k.find((x) => x.id === o.orderId)).toBeUndefined();
    const [code] = await db.read<{ used_count: number }>("t", "SELECT used_count FROM promo_codes WHERE code = 'T-PAYFAIL'");
    expect(code!.used_count).toBe(0);
  });

  it("refund is idempotent and can never exceed the charged amount", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    const ck = `order:${o.orderId}`;
    const r1 = await Promise.all([refund("t-r1", ck, 1000), refund("t-r1", ck, 1000)]);
    expect(r1.every((r) => r.status === "succeeded")).toBe(true);
    const over = await refund("t-r2", ck, o.total);
    expect(over.status).toBe("rejected");
    const [ch] = await db.read<{ refunded: number }>("t", "SELECT refunded FROM pay_charges WHERE key = $1", [ck]);
    expect(ch!.refunded).toBe(1000);
  });

  it("operator cancel with partial refund + later extra refund, capped by paid amount", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    await cancelOrder({ orderId: o.orderId, actor: { role: "operator", id: 1 }, reason: "operator: тест", refundAmount: 1000 });
    await operatorRefund({ orderId: o.orderId, amount: 500, clientKey: "k1", operatorId: 1, reason: "extra" });
    await operatorRefund({ orderId: o.orderId, amount: 500, clientKey: "k1", operatorId: 1, reason: "extra" }); // retry
    await expect(operatorRefund({ orderId: o.orderId, amount: o.total, clientKey: "k2", operatorId: 1, reason: "too much" })).rejects.toMatchObject({ code: "REFUND_EXCEEDS" });
    await drainRefunds(o.orderId);
    const [row] = await db.read<{ refunded_amount: number; refund_requested: number }>("t", "SELECT refunded_amount, refund_requested FROM orders WHERE id = $1", [o.orderId]);
    expect(row!.refund_requested).toBe(1500);
    expect(row!.refunded_amount).toBe(1500);
  });

  it("a refund that fails at the provider is retried until done, exactly once", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    process.env.PAYMENT_FAIL_RATE = "1";
    await cancelOrder({ orderId: o.orderId, actor: { role: "customer", id: c.id }, reason: "customer_request", guardCustomerId: c.id });
    await new Promise((r) => setTimeout(r, 200));
    process.env.PAYMENT_FAIL_RATE = "0";
    await db.write("t", "UPDATE refund_jobs SET next_attempt_at = now() WHERE order_id = $1", [o.orderId]);
    await Promise.all([processRefundJobs(50), processRefundJobs(50)]);
    const [row] = await db.read<{ refunded_amount: number; paid_amount: number }>("t", "SELECT refunded_amount, paid_amount FROM orders WHERE id = $1", [o.orderId]);
    expect(row!.refunded_amount).toBe(row!.paid_amount);
    const [n] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM pay_refunds WHERE charge_key = $1", [`order:${o.orderId}`]);
    expect(n!.n).toBe(1);
  });
});
