import { afterEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { kitchenAccept } from "@/lib/domain/kitchen";
import { fireRestaurantTimeouts } from "@/lib/domain/workers";
import { createCustomer, createPromo, drainRefunds, placeOrder, R1, sleep } from "./helpers";

afterEach(() => {
  process.env.RESTAURANT_TIMEOUT_MS = "180000";
});

describe("restaurant 3-minute timer", () => {
  it("cancels exactly once (racing instances) and refunds automatically", async () => {
    process.env.RESTAURANT_TIMEOUT_MS = "300";
    await createPromo("T-TIMER", { maxUses: 3 });
    const c = await createCustomer();
    const o = await placeOrder(c, { promo: "T-TIMER" });
    expect(o.status).toBe("accepted");
    await sleep(400);
    // Two "instances" fire the timer at the same moment.
    const fired = await Promise.all([fireRestaurantTimeouts(), fireRestaurantTimeouts()]);
    const ev = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND to_status = 'cancelled'", [o.orderId]);
    expect(ev[0]!.n).toBe(1);
    expect(fired.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
    const jobs = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM refund_jobs WHERE order_id = $1", [o.orderId]);
    expect(jobs[0]!.n).toBe(1);
    await drainRefunds(o.orderId);
    const [row] = await db.read<{ status: string; cancel_reason: string; refunded_amount: number; paid_amount: number }>("t", "SELECT status, cancel_reason, refunded_amount, paid_amount FROM orders WHERE id = $1", [o.orderId]);
    expect(row).toMatchObject({ status: "cancelled", cancel_reason: "restaurant_timeout" });
    expect(row!.refunded_amount).toBe(row!.paid_amount);
    const [code] = await db.read<{ used_count: number }>("t", "SELECT used_count FROM promo_codes WHERE code = 'T-TIMER'");
    expect(code!.used_count).toBe(0);
  });

  it("restaurant accepting in time wins against the timer", async () => {
    process.env.RESTAURANT_TIMEOUT_MS = "1500";
    const c = await createCustomer();
    const o = await placeOrder(c);
    await kitchenAccept(R1, 501, o.orderId);
    await sleep(1600);
    await fireRestaurantTimeouts();
    const [row] = await db.read<{ status: string }>("t", "SELECT status FROM orders WHERE id = $1", [o.orderId]);
    expect(row!.status).toBe("cooking");
  });

  it("a late accept after the timer fired is rejected", async () => {
    process.env.RESTAURANT_TIMEOUT_MS = "100";
    const c = await createCustomer();
    const o = await placeOrder(c);
    await sleep(200);
    await fireRestaurantTimeouts();
    await expect(kitchenAccept(R1, 501, o.orderId)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });
});
