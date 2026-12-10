import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { getOrderView } from "@/lib/domain/access";
import { operatorRefund } from "@/lib/domain/cancel";
import { createCustomer, deliverOrder, drainRefunds, placeOrder } from "./helpers";

const OPERATOR = { id: 1, role: "operator" as const, name: "op", restaurantId: null };

async function deliveredOrder(courierId: number): Promise<string> {
  const o = await placeOrder(await createCustomer());
  await deliverOrder(o.orderId, courierId);
  return o.orderId;
}

describe("refunds on old orders and provider refusals", () => {
  it("every seeded paid order has its charge at the provider (seed + migration 005)", async () => {
    const [r] = await db.read<{ missing: number; seeded: number }>(
      "t",
      `SELECT count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM pay_charges c WHERE c.key = 'order:' || o.id))::int AS missing,
              count(*)::int AS seeded
       FROM orders o WHERE o.paid_amount > 0 AND EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.instance = 'seed')`,
    );
    expect(r!.seeded).toBeGreaterThan(0);
    expect(r!.missing).toBe(0);
  });

  it("an old (seeded) delivered order can be refunded for real", async () => {
    const [old] = await db.read<{ id: string }>(
      "t",
      `SELECT o.id::text FROM orders o WHERE o.status = 'delivered' AND o.refund_requested = 0 AND o.paid_amount > 10000
         AND EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.instance = 'seed') ORDER BY o.id DESC LIMIT 1`,
    );
    const res = await operatorRefund({ orderId: old!.id, amount: 10000, clientKey: randomUUID(), operatorId: 1, reason: "t" });
    expect(res.error).toBeNull();
    expect(res.status).not.toBe("failed");
    await drainRefunds(old!.id);
    const [o] = await db.read<{ refunded_amount: number }>("t", "SELECT refunded_amount FROM orders WHERE id = $1", [old!.id]);
    expect(o!.refunded_amount).toBe(10000);
  });

  it("no charge at the provider => the operator gets an error right away, nothing is queued", async () => {
    const orderId = await deliveredOrder(429);
    await db.write("t", "DELETE FROM pay_charges WHERE key = 'order:' || $1", [orderId]);
    await expect(operatorRefund({ orderId, amount: 10000, clientKey: randomUUID(), operatorId: 1, reason: "t" })).rejects.toMatchObject({ code: "NO_CHARGE" });
    const [j] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM refund_jobs WHERE order_id = $1", [orderId]);
    expect(j!.n).toBe(0);
  });

  it("many concurrent refunds do not deadlock the connection pool", async () => {
    const orderId = await deliveredOrder(429);
    const n = 40; // more than DB_POOL_SIZE: each transaction must not need a second connection
    const all = Promise.all(Array.from({ length: n }, () => operatorRefund({ orderId, amount: 100, clientKey: randomUUID(), operatorId: 1, reason: "t" }).catch((e: unknown) => e)));
    const res = await Promise.race([all, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 60_000))]);
    expect(res).not.toBe("timeout");
    await drainRefunds(orderId, 30_000);
    const [o] = await db.read<{ refunded_amount: number }>("t", "SELECT refunded_amount FROM orders WHERE id = $1", [orderId]);
    expect(o!.refunded_amount).toBe(n * 100);
  }, 120_000);

  it("a provider refusal is final and visible: job failed, amount released, operator sees why", async () => {
    const orderId = await deliveredOrder(430);
    // The provider already refunded this charge in full (e.g. through its own dashboard): our refund is refused.
    await db.write("t", "UPDATE pay_charges SET refunded = amount WHERE key = 'order:' || $1", [orderId]);
    const key = randomUUID();
    const res = await operatorRefund({ orderId, amount: 10000, clientKey: key, operatorId: 1, reason: "t" });
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/Провайдер відмовив.*перевищила/);

    const [s] = await db.read<{ job: string; next_in_sec: number; requested: number; events: number }>(
      "t",
      `SELECT (SELECT status FROM refund_jobs WHERE order_id = $1) AS job,
              (SELECT refund_requested FROM orders WHERE id = $1) AS requested,
              (SELECT count(*)::int FROM order_events WHERE order_id = $1 AND kind = 'refund_failed') AS events`,
      [orderId],
    );
    expect(s).toMatchObject({ job: "failed", requested: 0, events: 1 }); // not "pending, retry in 10 min"
    const view = await getOrderView(OPERATOR, orderId);
    expect(view!.refundFailures).toHaveLength(1);
    expect(view!.refundFailures![0]).toMatchObject({ amount: 10000 });

    // A retry with the same key returns the same answer, it does not silently re-queue.
    const again = await operatorRefund({ orderId, amount: 10000, clientKey: key, operatorId: 1, reason: "t" });
    expect(again).toMatchObject({ status: "failed", replay: true });
  });
});
