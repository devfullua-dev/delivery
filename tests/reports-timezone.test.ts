import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { dailySummary, ordersCsvStream } from "@/lib/domain/reports";
import { formatZoned, periodRange, startOfDay } from "@/lib/report-period";
import { createCustomer, placeOrder } from "./helpers";

const TZ = "Europe/Kyiv";

async function csvRows(from: string, to: string): Promise<string[][]> {
  const text = await new Response(ordersCsvStream(from, to)).text();
  return text.replace(/^\uFEFF/, "").trim().split("\n").slice(1).filter(Boolean).map((l) => l.split(","));
}

/** Regression #12: CSV and the daily summary count the same Kyiv calendar day. */
describe("report day boundaries (Europe/Kyiv)", () => {
  it("Kyiv midnight in UTC, including DST switch days (23 h and 25 h)", () => {
    expect(startOfDay("2026-11-20", TZ).toISOString()).toBe("2026-11-19T22:00:00.000Z"); // winter UTC+2
    expect(startOfDay("2026-07-01", TZ).toISOString()).toBe("2026-06-30T21:00:00.000Z"); // summer UTC+3
    const spring = periodRange("2026-03-29", "2026-03-29", TZ);
    expect((spring.end.getTime() - spring.start.getTime()) / 3600_000).toBe(23);
    const autumn = periodRange("2026-10-25", "2026-10-25", TZ);
    expect((autumn.end.getTime() - autumn.start.getTime()) / 3600_000).toBe(25);
    expect(formatZoned(new Date("2026-11-19T22:30:00Z"), TZ)).toBe("2026-11-20T00:30:00+02:00");
  });

  it("orders around midnight: CSV and summary agree, both by Kyiv time", async () => {
    // A random past date per run, so earlier runs / caches cannot interfere.
    const day = new Date(Date.UTC(2024, 0, 1) + Math.floor(Math.random() * 600) * 86400_000).toISOString().slice(0, 10);
    const start = startOfDay(day, TZ).getTime();
    const at = {
      justAfterMidnightKyiv: new Date(start + 30 * 60_000), // still the PREVIOUS day in UTC
      lastMinuteKyiv: new Date(periodRange(day, day, TZ).end.getTime() - 60_000),
      nextDayKyiv: new Date(periodRange(day, day, TZ).end.getTime() + 60_000), // still the SAME day in UTC
      beforeMidnightKyiv: new Date(start - 60_000),
    };
    const ids: Record<string, string> = {};
    for (const [name, when] of Object.entries(at)) {
      const o = await placeOrder(await createCustomer());
      await db.write("t", "UPDATE orders SET created_at = $2 WHERE id = $1", [o.orderId, when]);
      ids[name] = o.orderId;
    }
    // An unpaid order that day is not an order in either report.
    const unpaid = await placeOrder(await createCustomer());
    await db.write("t", "UPDATE orders SET created_at = $2, status = 'payment_failed' WHERE id = $1", [unpaid.orderId, at.justAfterMidnightKyiv]);

    const rows = await csvRows(day, day);
    const csvIds = rows.map((r) => r[0]);
    expect(csvIds).toEqual(expect.arrayContaining([ids.justAfterMidnightKyiv, ids.lastMinuteKyiv]));
    expect(csvIds).not.toContain(ids.nextDayKyiv);
    expect(csvIds).not.toContain(ids.beforeMidnightKyiv);
    expect(csvIds).not.toContain(unpaid.orderId);
    const summary = await dailySummary(day);
    expect(summary.orders).toBe(rows.length);
    // Timestamps in the CSV are Kyiv wall time with an explicit offset.
    const row = rows.find((r) => r[0] === ids.justAfterMidnightKyiv)!;
    expect(row[1]).toBe(`${day}T00:30:00${formatZoned(at.justAfterMidnightKyiv, TZ).slice(19)}`);
  });
});
