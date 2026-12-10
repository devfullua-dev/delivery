import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "@/lib/config";
import { dailySummary } from "@/lib/domain/reports";
import { tryRedis } from "@/lib/redis";
import { SUMMARY_FRESHNESS_BUDGET_MS, SUMMARY_MAX_AGE_SEC_DEFAULT, SUMMARY_POLL_MS } from "@/lib/summary-freshness";
import { createCustomer, placeOrder, sleep } from "./helpers";

const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });

/** Regression #4: the daily summary is never more than 1 minute behind. */
describe("daily summary freshness", () => {
  beforeAll(() => {
    process.env.SUMMARY_MAX_AGE_SEC = "1";
  });
  afterAll(() => {
    delete process.env.SUMMARY_MAX_AGE_SEC;
  });

  it("server cache age + client refresh period stay within one minute", () => {
    expect(SUMMARY_MAX_AGE_SEC_DEFAULT * 1000 + SUMMARY_POLL_MS).toBeLessThan(SUMMARY_FRESHNESS_BUDGET_MS);
    delete process.env.SUMMARY_MAX_AGE_SEC;
    expect(config.summaryMaxAgeSec()).toBe(SUMMARY_MAX_AGE_SEC_DEFAULT);
    process.env.SUMMARY_MAX_AGE_SEC = "600"; // misconfiguration is clamped, not obeyed
    expect(config.summaryMaxAgeSec() * 1000 + SUMMARY_POLL_MS).toBeLessThan(SUMMARY_FRESHNESS_BUDGET_MS);
    process.env.SUMMARY_MAX_AGE_SEC = "1";
  });

  it("a new order shows up once the cache age passes, memory and Redis copies do not stack", async () => {
    const before = await dailySummary(today());
    await placeOrder(await createCustomer());
    await sleep(1100);
    const after = await dailySummary(today());
    expect(after.orders).toBe(before.orders + 1);
    expect(Date.now() - Date.parse(after.generatedAt)).toBeLessThan(1500);
  });

  it("an old copy in Redis is ignored even if its TTL has not expired", async () => {
    const date = "2026-01-02";
    const stale = { date, generatedAt: new Date(Date.now() - 120_000).toISOString(), orders: -1, delivered: 0, cancelled: 0, active: 0, revenue: 0, avgDeliveryMinutes: null, cancellationsByReason: [] };
    await tryRedis("t", (r) => r.set(`cache:summary:${date}`, JSON.stringify(stale), "EX", 300), null);
    const v = await dailySummary(date);
    expect(v.orders).toBeGreaterThanOrEqual(0);
    expect(Date.now() - Date.parse(v.generatedAt)).toBeLessThan(1500);
  });
});
