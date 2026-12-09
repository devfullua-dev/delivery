import { config } from "../config";
import { db } from "../db";
import { errMessage, log } from "../log";
import { cancelOrder } from "./cancel";
import { reconcilePendingPayments } from "./checkout";
import { createOffers, expireOffers } from "./dispatch";
import { processRefundJobs } from "./refunds";

/**
 * Background loop, started in EVERY app instance (src/instrumentation.ts).
 * Timers are not in-process setTimeouts: deadlines live in PostgreSQL (orders.restaurant_deadline,
 * courier_offers.expires_at). Each tick, any instance may fire due timers; the CAS in the UPDATE
 * guarantees each fires exactly once. If the instance that "started" a timer dies, the other one
 * fires it on its next tick (≤ 1 s + storage latency).
 */

export async function fireRestaurantTimeouts(): Promise<number> {
  const due = await db.read<{ id: string }>(
    "timers.restaurantDue",
    "SELECT id::text FROM orders WHERE status = 'accepted' AND restaurant_deadline <= now() ORDER BY restaurant_deadline LIMIT 50",
  );
  let fired = 0;
  for (const o of due) {
    try {
      await cancelOrder({ orderId: o.id, actor: { role: "system", id: null }, reason: "restaurant_timeout" });
      fired++;
      log.info("timer.fired", { timer: "restaurant_timeout", orderId: o.id });
    } catch {
      // Lost the CAS race (restaurant accepted at the last moment or another instance fired) — fine.
    }
  }
  return fired;
}

export async function tick(): Promise<void> {
  const steps: [string, () => Promise<unknown>][] = [
    ["restaurant_timeouts", fireRestaurantTimeouts],
    ["offer_expiry", expireOffers],
    ["dispatch", createOffers],
    ["refunds", () => processRefundJobs()],
  ];
  for (const [name, fn] of steps) {
    try {
      await fn();
    } catch (e) {
      log.warn("worker.step_failed", { step: name, error: errMessage(e) });
    }
  }
}

const g = globalThis as unknown as { __workersStarted?: boolean };

export function startWorkers(): void {
  if (g.__workersStarted || !config.workersEnabled()) return;
  g.__workersStarted = true;
  log.info("workers.started", { tickMs: config.workerTickMs() });
  let n = 0;
  const loop = async () => {
    const started = Date.now();
    await tick();
    if (++n % 5 === 0) await reconcilePendingPayments().catch((e) => log.warn("worker.step_failed", { step: "payments", error: errMessage(e) }));
    setTimeout(loop, Math.max(100, config.workerTickMs() - (Date.now() - started)));
  };
  setTimeout(loop, 1000);
}
