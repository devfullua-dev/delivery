import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { cancelOrder, operatorRefund } from "@/lib/domain/cancel";
import { cancelRefundFromBody, refundAmountFromBody } from "@/lib/domain/refund-input";
import { parseUAH } from "@/lib/money";
import { createCustomer, deliverOrder, drainRefunds, placeOrder } from "./helpers";

const refunded = async (orderId: string) => {
  const [r] = await db.read<{ jobs: number[]; provider: number; order_refunded: number; requested: number }>(
    "t",
    `SELECT (SELECT coalesce(array_agg(amount ORDER BY id), '{}') FROM refund_jobs WHERE order_id = $1) AS jobs,
            (SELECT coalesce(sum(amount), 0)::int FROM pay_refunds WHERE charge_key = 'order:' || $1) AS provider,
            (SELECT refunded_amount FROM orders WHERE id = $1) AS order_refunded,
            (SELECT refund_requested FROM orders WHERE id = $1) AS requested`,
    [orderId],
  );
  return r!;
};

/** Regression #2: "100 грн" must refund exactly 100 ₴, never the whole order. */
describe("partial refund amount parsing", () => {
  it("parses what operators type into kopecks", () => {
    expect(parseUAH("100")).toBe(10000);
    expect(parseUAH("100 грн")).toBe(10000);
    expect(parseUAH("100грн.")).toBe(10000);
    expect(parseUAH(" 100,50 ₴ ")).toBe(10050);
    expect(parseUAH("100.5")).toBe(10050);
    expect(parseUAH("1 000,25 UAH")).toBe(100025);
    for (const bad of ["", "abc", "100 доларів", "-5", "10.123", "1,000.50", "1e3", "₴"]) expect(parseUAH(bad)).toBeNull();
  });

  it("API body: a partial refund without a valid amount is a 400, never a full refund", () => {
    expect(cancelRefundFromBody({ refund: "full" })).toBeUndefined();
    expect(cancelRefundFromBody({ refund: "none" })).toBe(0);
    expect(cancelRefundFromBody({ refund: "partial", refundAmount: 10000 })).toBe(10000);
    for (const amount of [null, undefined, "100 грн", 100.5, -100, 0, Number.NaN]) {
      expect(() => cancelRefundFromBody({ refund: "partial", refundAmount: amount })).toThrow(/сума/i);
    }
    expect(() => cancelRefundFromBody({ refundAmount: null })).toThrow(); // the old "null = full" contract is gone
    expect(() => refundAmountFromBody("10000")).toThrow();
  });

  it("cancel with a partial refund of 100 ₴ refunds exactly 10000 kopecks at the provider", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    expect(o.total).toBeGreaterThan(10000);
    await cancelOrder({ orderId: o.orderId, actor: { role: "operator", id: 1 }, reason: "operator: test", refundAmount: parseUAH("100 грн")! });
    await drainRefunds(o.orderId);
    expect(await refunded(o.orderId)).toEqual({ jobs: [10000], provider: 10000, order_refunded: 10000, requested: 10000 });
  });
});

/** Regression #5: partial refunds on a DELIVERED order, without double or excess refunds. */
describe("refunds on a delivered order", () => {
  it("partial refund, idempotent retry, then the rest; never more than charged", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    await deliverOrder(o.orderId);
    const key = randomUUID();
    await operatorRefund({ orderId: o.orderId, amount: 10000, clientKey: key, operatorId: 1, reason: "missing dish" });
    await operatorRefund({ orderId: o.orderId, amount: 10000, clientKey: key, operatorId: 1, reason: "missing dish" }); // retry
    await drainRefunds(o.orderId);
    expect(await refunded(o.orderId)).toMatchObject({ jobs: [10000], provider: 10000, order_refunded: 10000 });

    const rest = o.total - 10000;
    await expect(operatorRefund({ orderId: o.orderId, amount: rest + 1, clientKey: randomUUID(), operatorId: 1, reason: "x" })).rejects.toMatchObject({ code: "REFUND_EXCEEDS" });
    await operatorRefund({ orderId: o.orderId, amount: rest, clientKey: randomUUID(), operatorId: 1, reason: "x" });
    await drainRefunds(o.orderId);
    expect(await refunded(o.orderId)).toMatchObject({ provider: o.total, order_refunded: o.total, requested: o.total });
    await expect(operatorRefund({ orderId: o.orderId, amount: 1, clientKey: randomUUID(), operatorId: 1, reason: "x" })).rejects.toMatchObject({ code: "REFUND_EXCEEDS" });
  });

  it("concurrent different refunds cannot exceed the charge", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    await deliverOrder(o.orderId);
    const half = Math.ceil(o.total / 2) + 100;
    const res = await Promise.allSettled([1, 2, 3].map(() => operatorRefund({ orderId: o.orderId, amount: half, clientKey: randomUUID(), operatorId: 1, reason: "x" })));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await drainRefunds(o.orderId);
    expect((await refunded(o.orderId)).provider).toBe(half);
  });

  it("an active order cannot be refunded without cancelling it", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    await expect(operatorRefund({ orderId: o.orderId, amount: 100, clientKey: randomUUID(), operatorId: 1, reason: "x" })).rejects.toMatchObject({ code: "INVALID_STATE" });
  });
});

/** Regression #13: a retry with the same key returns the first result, never "amount exceeded". */
describe("refund retries with the same idempotency key", () => {
  it("sequential retry after the order is fully refunded: same refund, no REFUND_EXCEEDS", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    await deliverOrder(o.orderId);
    const key = randomUUID();
    const first = await operatorRefund({ orderId: o.orderId, amount: o.total, clientKey: key, operatorId: 1, reason: "all" });
    await drainRefunds(o.orderId);
    const again = await operatorRefund({ orderId: o.orderId, amount: o.total, clientKey: key, operatorId: 1, reason: "all" });
    expect(again).toMatchObject({ refundId: first.refundId, amount: o.total, replay: true, status: "done" });
    expect(first.replay).toBe(false);
    expect((await refunded(o.orderId)).provider).toBe(o.total);
  });

  it("concurrent duplicates of one request (lost answer + retry): one refund, no false error", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    await deliverOrder(o.orderId);
    const key = randomUUID();
    const amount = o.total - 100; // leaves less than `amount` for the duplicate, as in the bug report
    const res = await Promise.all(Array.from({ length: 5 }, () => operatorRefund({ orderId: o.orderId, amount, clientKey: key, operatorId: 1, reason: "x" })));
    expect(new Set(res.map((r) => r.refundId)).size).toBe(1);
    expect(res.filter((r) => !r.replay)).toHaveLength(1);
    await drainRefunds(o.orderId);
    expect(await refunded(o.orderId)).toMatchObject({ jobs: [amount], provider: amount });
  });

  it("the same key with a different amount is rejected explicitly", async () => {
    const c = await createCustomer();
    const o = await placeOrder(c);
    await deliverOrder(o.orderId);
    const key = randomUUID();
    await operatorRefund({ orderId: o.orderId, amount: 1000, clientKey: key, operatorId: 1, reason: "x" });
    await expect(operatorRefund({ orderId: o.orderId, amount: 2000, clientKey: key, operatorId: 1, reason: "x" })).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
});
