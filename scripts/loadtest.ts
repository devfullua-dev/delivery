/**
 * Load test: within LOAD_WINDOW_SEC (60 s) LOAD_CLIENTS (300) customers check out through the balancer
 * (both instances) with a fresh promo code limited to 100 uses, while the courier simulator (20 couriers)
 * is running. Restaurant bots accept and mark orders ready. Then it waits until every paid order is final
 * and verifies:
 *   1. the promo code was used exactly 100 times;
 *   2. every paid order is either delivered, or cancelled with a full refund;
 *   3. no order was ever held by two couriers at the same time (and no courier held two at once);
 *   4. sum(charges) - sum(refunds) == sum(totals of delivered orders) - sum(partial refunds on them).
 * Cancellations and refunds under load (LOAD_CANCEL_EVERY, default every 20th order of each kind):
 *   - restaurant rejects (order id % N == 0), customer cancels (== 1) — both while still "accepted",
 *     the customer double-clicks "cancel";
 *   - operator cancels with a full refund wherever the order is (== 2), the request is sent twice at once;
 *   - operator partial refund of 100 ₴ on a delivered order (== 3), same Idempotency-Key sent twice at
 *     once and once more later (retry) — must refund exactly once.
 *   Extra checks: no order refunded twice (provider refunds == orders.refunded_amount <= paid), cancelled
 *   promo orders gave their use back (live = 100 - released).
 *
 * Usage: docker compose up -d   then   pnpm load
 * Env: BASE_URL (http://localhost:8090), DATABASE_URL (compose Postgres on :5440), LOAD_CLIENTS, LOAD_WINDOW_SEC,
 *      LOAD_WAIT_MIN (max minutes to wait for deliveries, default 30), LOAD_PROMO_LIMIT (100).
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";

const BASE = process.env.BASE_URL ?? "http://localhost:8090";
const DB = process.env.DATABASE_URL ?? "postgres://delivery:delivery@localhost:5440/delivery";
const CLIENTS = Number(process.env.LOAD_CLIENTS ?? 300);
const WINDOW = Number(process.env.LOAD_WINDOW_SEC ?? 60);
const WAIT_MIN = Number(process.env.LOAD_WAIT_MIN ?? 30);
const LIMIT = Number(process.env.LOAD_PROMO_LIMIT ?? 100);
const FIRST_ID = 20_000;
const CANCEL_EVERY = Number(process.env.LOAD_CANCEL_EVERY ?? 20);
type Chaos = "reject" | "customer" | "operator" | "partial" | null;
const chaosOf = (orderId: string | number): Chaos => {
  if (CANCEL_EVERY <= 0) return null;
  const m = Number(orderId) % CANCEL_EVERY;
  return m === 0 ? "reject" : m === 1 ? "customer" : m === 2 ? "operator" : m === 3 ? "partial" : null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out = (msg: string) => console.log(`[load] ${new Date().toISOString().slice(11, 19)} ${msg}`);

class Session {
  cookie = "";
  constructor(readonly userId: number) {}
  async login() {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: this.userId }) });
    if (!res.ok) throw new Error(`login ${this.userId}: ${res.status}`);
    this.cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  }
  async req<T>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T; instance: string | null }> {
    const res = await fetch(BASE + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie: this.cookie, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : null) as T, instance: res.headers.get("x-instance") };
  }
}

async function main() {
  const db = new Client({ connectionString: DB });
  await db.connect();
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => null);
  if (!health) throw new Error(`App is not reachable at ${BASE}. Start it with: docker compose up -d`);
  const sim = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM courier_state WHERE simulated AND on_shift AND last_seen_at > now() - interval '1 minute'");
  out(`couriers of the simulator online: ${sim.rows[0]!.n}${sim.rows[0]!.n === 0 ? "  (!) start it: docker compose up -d simulator" : ""}`);

  // ---- setup (direct DB, idempotent): fresh promo + 300 load-test customers near 24/7 restaurants
  const code = `LOAD${Date.now().toString(36).toUpperCase()}`;
  await db.query("INSERT INTO promo_codes (code, title, kind, value, first_order_only, max_uses) VALUES ($1, 'load test', 'fixed', 20000, false, $2)", [code, LIMIT]);
  const rest = (await db.query<{ id: number; lat: number; lng: number }>("SELECT id, lat, lng FROM restaurants WHERE open_min = 0 AND close_min = 1440 ORDER BY id")).rows;
  await db.query("UPDATE dishes SET is_stopped = false WHERE restaurant_id = ANY($1::int[])", [rest.map((r) => r.id)]);
  const clients = Array.from({ length: CLIENTS }, (_, i) => ({ id: FIRST_ID + i, restaurant: rest[i % rest.length]! }));
  for (const c of clients) {
    await db.query("INSERT INTO users (id, role, name, phone) VALUES ($1, 'customer', $2, $3) ON CONFLICT (id) DO NOTHING", [c.id, `Load client ${c.id}`, `+38050${String(c.id).padStart(7, "0")}`]);
    const ang = Math.random() * Math.PI * 2;
    const lat = c.restaurant.lat + Math.sin(ang) * 0.006, lng = c.restaurant.lng + Math.cos(ang) * 0.009;
    await db.query(
      `INSERT INTO customer_addresses (id, user_id, label, street, lat, lng)
       SELECT $1, $1, 'Load', 'вул. Навантажувальна, ' || ($1 - ${FIRST_ID}), CASE WHEN zone @> point($3, $2) THEN $2 ELSE lat END, CASE WHEN zone @> point($3, $2) THEN $3 ELSE lng END
       FROM restaurants WHERE id = $4
       ON CONFLICT (id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng`,
      [c.id, lat, lng, c.restaurant.id],
    );
  }
  const dishes = new Map((await db.query<{ restaurant_id: number; id: number }>("SELECT DISTINCT ON (restaurant_id) restaurant_id, id FROM dishes ORDER BY restaurant_id, id")).rows.map((r) => [r.restaurant_id, r.id]));
  const startedAt = new Date();
  out(`promo ${code} (limit ${LIMIT}), ${CLIENTS} clients, ${rest.length} restaurants, window ${WINDOW}s, base ${BASE}`);

  // ---- restaurant bots: accept every new order, mark it ready 2 s later. Orders picked for
  // "reject"/"customer" stay unaccepted until the checkout window is over (the 3-min timer is far away).
  let botsRunning = true;
  let cancelPhase = false;
  const bots = rest.map(async (r) => {
    const s = new Session(500 + r.id);
    await s.login();
    const cooking = new Map<string, number>();
    while (botsRunning) {
      try {
        const { data } = await s.req<{ id: string; status: string }[]>("/api/kitchen/orders");
        for (const o of data ?? []) {
          const chaos = chaosOf(o.id);
          if (o.status === "accepted" && chaos === "reject") {
            if (cancelPhase) await s.req(`/api/kitchen/orders/${o.id}`, { action: "reject", reason: "load test: kitchen overloaded" });
          } else if (o.status === "accepted" && chaos === "customer") {
            /* the customer cancels it in the cancel phase */
          } else if (o.status === "accepted") await s.req(`/api/kitchen/orders/${o.id}`, { action: "accept" });
          if (o.status === "cooking") {
            const t = cooking.get(o.id) ?? Date.now();
            cooking.set(o.id, t);
            if (Date.now() - t > 2000) await s.req(`/api/kitchen/orders/${o.id}`, { action: "ready" });
          }
        }
      } catch {
        /* keep going */
      }
      await sleep(1000);
    }
  });

  // ---- 300 clients within the window
  const stats = { ok: 0, promoApplied: 0, promoRejected: 0, failed: 0, doubleClicks: 0, instances: new Map<string, number>(), latencies: [] as number[] };
  const orderIds: string[] = [];
  const ownerOf = new Map<string, number>();
  await Promise.all(
    clients.map(async (c) => {
      await sleep(Math.random() * (WINDOW - 8) * 1000);
      const s = new Session(c.id);
      try {
        await s.login();
        await s.req("/api/cart", { action: "set", dishId: dishes.get(c.restaurant.id), qty: 2, replace: true });
        const addressId = c.id;
        const key = randomUUID();
        const t0 = Date.now();
        const double = Math.random() < 0.1;
        const send = () => s.req<{ orderId: string; discount: number; status: string; error?: { code: string } }>("/api/checkout", { addressId, promoCode: code }, { "Idempotency-Key": key });
        let r = double ? (await Promise.all([send(), send()]))[0] : await send();
        if (double) stats.doubleClicks++;
        if (r.status === 409 && r.data.error?.code === "PROMO_UNAVAILABLE") {
          stats.promoRejected++;
          r = await s.req("/api/checkout", { addressId, promoCode: null }, { "Idempotency-Key": randomUUID() });
        }
        stats.latencies.push(Date.now() - t0);
        if (r.instance) stats.instances.set(r.instance, (stats.instances.get(r.instance) ?? 0) + 1);
        if (r.status < 300) {
          stats.ok++;
          if (r.data.discount > 0) stats.promoApplied++;
          orderIds.push(r.data.orderId);
          ownerOf.set(r.data.orderId, c.id);
        } else {
          stats.failed++;
          out(`checkout failed for ${c.id}: ${r.status} ${JSON.stringify(r.data)}`);
        }
      } catch (e) {
        stats.failed++;
        out(`client ${c.id} error: ${(e as Error).message}`);
      }
    }),
  );
  const placedIn = (Date.now() - startedAt.getTime()) / 1000;
  const lat = stats.latencies.sort((a, b) => a - b);
  out(`placed ${stats.ok} orders in ${placedIn.toFixed(1)}s (failed ${stats.failed}); promo applied ${stats.promoApplied}, rejected ${stats.promoRejected}; double-clicks ${stats.doubleClicks}`);
  out(`checkout latency p50=${lat[Math.floor(lat.length / 2)]}ms p95=${lat[Math.floor(lat.length * 0.95)]}ms; by instance: ${JSON.stringify(Object.fromEntries(stats.instances))}`);

  // ---- cancellations under load (orders are spread over every status right now)
  const operator = new Session(1);
  await operator.login();
  const chaosStats = { customer: 0, operator: 0, reject: 0, partial: 0, duplicateRejected: 0 };
  cancelPhase = true;
  await Promise.all(
    orderIds.map(async (id) => {
      const kind = chaosOf(id);
      if (kind === "customer") {
        const s = new Session(ownerOf.get(id)!);
        await s.login();
        const r = await Promise.all([s.req(`/api/orders/${id}/cancel`, {}), s.req(`/api/orders/${id}/cancel`, {})]); // double click
        if (r.some((x) => x.status < 300)) chaosStats.customer++;
        chaosStats.duplicateRejected += r.filter((x) => x.status === 409).length;
      } else if (kind === "operator") {
        const body = { reason: "load test: operator cancel", refund: "full" };
        const r = await Promise.all([operator.req(`/api/support/orders/${id}/cancel`, body), operator.req(`/api/support/orders/${id}/cancel`, body)]);
        if (r.some((x) => x.status < 300)) chaosStats.operator++;
        chaosStats.duplicateRejected += r.filter((x) => x.status === 409).length;
      }
    }),
  );
  out(`cancel phase: customer ${chaosStats.customer}, operator ${chaosStats.operator} (duplicates refused: ${chaosStats.duplicateRejected}); kitchen rejects run in the bots`);

  // ---- wait for completion
  const deadline = Date.now() + WAIT_MIN * 60_000;
  for (;;) {
    const r = await db.query<{ status: string; n: number }>("SELECT status, count(*)::int AS n FROM orders WHERE id = ANY($1::bigint[]) GROUP BY status", [orderIds]);
    const by = Object.fromEntries(r.rows.map((x) => [x.status, x.n]));
    const pendingRefunds = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM refund_jobs WHERE order_id = ANY($1::bigint[]) AND status = 'pending'", [orderIds])).rows[0]!.n;
    const open = r.rows.filter((x) => !["delivered", "cancelled", "payment_failed"].includes(x.status)).reduce((a, x) => a + x.n, 0);
    out(`progress: ${JSON.stringify(by)} pendingRefunds=${pendingRefunds}`);
    if (open === 0 && pendingRefunds === 0) break;
    if (Date.now() > deadline) {
      out(`(!) timeout after ${WAIT_MIN} min — verifying what is final so far`);
      break;
    }
    await sleep(10_000);
  }
  botsRunning = false;
  await Promise.race([Promise.all(bots), sleep(3000)]);

  // ---- partial refunds on delivered orders: same key twice at once, then a late retry
  const delivered = (await db.query<{ id: string; total: number }>("SELECT id::text, total FROM orders WHERE id = ANY($1::bigint[]) AND status = 'delivered'", [orderIds])).rows.filter((o) => chaosOf(o.id) === "partial");
  let retriesOk = 0;
  await Promise.all(
    delivered.map(async (o) => {
      const amount = Math.min(10_000, o.total - 1);
      const key = randomUUID();
      const send = () => operator.req<{ refund?: { replay: boolean } }>(`/api/support/orders/${o.id}/refund`, { amount, reason: "load test: partial" }, { "Idempotency-Key": key });
      const r = await Promise.all([send(), send()]);
      await sleep(500);
      const late = await send();
      if ([...r, late].every((x) => x.status < 300)) retriesOk++;
    }),
  );
  chaosStats.partial = delivered.length;
  out(`partial refunds on ${delivered.length} delivered orders; duplicate/late retries answered OK: ${retriesOk}/${delivered.length}`);
  for (let i = 0; i < 60; i++) {
    const n = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM refund_jobs WHERE order_id = ANY($1::bigint[]) AND status = 'pending'", [orderIds])).rows[0]!.n;
    if (n === 0) break;
    await sleep(2000);
  }

  // ---- verification
  const checks: [string, boolean, string][] = [];
  const promo = (await db.query<{ used: number; total: number; live: number }>(
    `SELECT p.used_count AS used, (SELECT count(*)::int FROM promo_redemptions WHERE code = p.code) AS total,
            (SELECT count(*)::int FROM promo_redemptions WHERE code = p.code AND released_at IS NULL) AS live FROM promo_codes p WHERE code = $1`,
    [code],
  )).rows[0]!;
  const promoCancelled = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE id = ANY($1::bigint[]) AND promo_code = $2 AND status = 'cancelled'", [orderIds, code])).rows[0]!.n;
  checks.push([
    `promo used exactly ${LIMIT} times; cancelled orders gave their use back`,
    promo.total === LIMIT && stats.promoApplied === LIMIT && promo.used === promo.live && promo.live === LIMIT - promoCancelled,
    `redemptions=${promo.total}, applied in responses=${stats.promoApplied}, cancelled with promo=${promoCancelled}, live=${promo.live}, counter=${promo.used}`,
  ]);

  const bad = (await db.query<{ id: string; status: string; paid: number; refunded: number }>(
    `SELECT id::text, status, paid_amount AS paid, refunded_amount AS refunded FROM orders
     WHERE id = ANY($1::bigint[]) AND paid_amount > 0 AND NOT (status = 'delivered' OR (status = 'cancelled' AND refunded_amount = paid_amount))`,
    [orderIds],
  )).rows;
  checks.push(["every paid order is delivered or cancelled with refund", bad.length === 0, bad.length ? `violations: ${JSON.stringify(bad.slice(0, 5))}` : "ok"]);

  const twoCouriers = (await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (SELECT order_id FROM courier_offers WHERE order_id = ANY($1::bigint[]) AND state = 'accepted' GROUP BY order_id HAVING count(*) > 1) x`,
    [orderIds],
  )).rows[0]!.n;
  const overlaps = (await db.query<{ n: number }>(
    `WITH iv AS (
       SELECT id, courier_id, courier_assigned_at AS s, COALESCE(delivered_at, cancelled_at, now()) AS e
       FROM orders WHERE id = ANY($1::bigint[]) AND courier_assigned_at IS NOT NULL)
     SELECT count(*)::int AS n FROM iv a JOIN iv b ON a.courier_id = b.courier_id AND a.id < b.id AND a.s < b.e AND b.s < a.e`,
    [orderIds],
  )).rows[0]!.n;
  checks.push(["no order held by two couriers; no courier with two orders at once", twoCouriers === 0 && overlaps === 0, `orders with >1 accepted offer: ${twoCouriers}, overlapping assignments: ${overlaps}`]);

  const money = (await db.query<{ charged: string; refunded: string; delivered: string }>(
    `SELECT COALESCE((SELECT sum(amount) FROM pay_charges WHERE order_id = ANY($1::bigint[]) AND status = 'succeeded'), 0) AS charged,
            COALESCE((SELECT sum(r.amount) FROM pay_refunds r JOIN pay_charges c ON c.key = r.charge_key WHERE c.order_id = ANY($1::bigint[])), 0) AS refunded,
            COALESCE((SELECT sum(total - refunded_amount) FROM orders WHERE id = ANY($1::bigint[]) AND status = 'delivered'), 0) AS delivered`,
    [orderIds],
  )).rows[0]!;
  const net = Number(money.charged) - Number(money.refunded);
  const doubles = (await db.query<{ id: string; provider: number; refunded: number; paid: number }>(
    `SELECT o.id::text, COALESCE((SELECT sum(r.amount) FROM pay_refunds r WHERE r.charge_key = 'order:' || o.id), 0)::int AS provider,
            o.refunded_amount AS refunded, o.paid_amount AS paid
       FROM orders o WHERE o.id = ANY($1::bigint[])`,
    [orderIds],
  )).rows.filter((r) => r.provider !== r.refunded || r.refunded > r.paid);
  const byKind = (await db.query<{ kind: string; n: number; refunded: string }>(
    `SELECT CASE WHEN status = 'delivered' AND refunded_amount > 0 THEN 'delivered+partial'
                 WHEN status = 'cancelled' THEN 'cancelled:' || split_part(cancel_reason, ':', 1) ELSE status END AS kind,
            count(*)::int AS n, sum(refunded_amount)::text AS refunded
       FROM orders WHERE id = ANY($1::bigint[]) GROUP BY 1 ORDER BY 1`,
    [orderIds],
  )).rows;
  out(`final: ${byKind.map((k) => `${k.kind}=${k.n} (refunded ${Number(k.refunded) / 100} ₴)`).join(", ")}`);
  checks.push([
    "no double refund, never more than charged (provider == order record) under cancellations",
    doubles.length === 0 && chaosStats.customer + chaosStats.operator + chaosStats.partial > 0,
    doubles.length ? `violations: ${JSON.stringify(doubles.slice(0, 5))}` : `customer cancels ${chaosStats.customer}, operator cancels ${chaosStats.operator}, partial refunds ${chaosStats.partial}, duplicate requests refused ${chaosStats.duplicateRejected}`,
  ]);
  checks.push(["charges - refunds == delivered totals (net of partial refunds)", net === Number(money.delivered), `charged=${money.charged} refunded=${money.refunded} net=${net} delivered=${money.delivered} (kopecks)`]);

  const dupOrders = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM (SELECT customer_id FROM orders WHERE customer_id >= $1 AND created_at >= $2 GROUP BY customer_id, idempotency_key HAVING count(*) > 1) x", [FIRST_ID, startedAt])).rows[0]!.n;
  checks.push(["double clicks created no duplicate orders", dupOrders === 0, `duplicates=${dupOrders}`]);

  console.log("\n================ LOAD TEST RESULT ================");
  for (const [name, ok, detail] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}\n      ${detail}`);
  console.log("==================================================");
  await db.end();
  process.exit(checks.every((c) => c[1]) ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
