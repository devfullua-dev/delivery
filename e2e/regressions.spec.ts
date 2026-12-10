import { expect, test, type Browser, type BrowserContext } from "@playwright/test";
import { Client } from "pg";
import { randomUUID } from "node:crypto";

/** Regression E2E for the 7 review findings, against the full stack (2 instances behind nginx). */
const DB = process.env.DATABASE_URL ?? "postgres://delivery:delivery@localhost:5440/delivery";

async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: DB });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

async function login(ctx: BrowserContext, userId: number) {
  const res = await ctx.request.post("/api/auth/login", { data: { userId } });
  expect(res.ok()).toBeTruthy();
}

/** A customer without active orders + an in-zone 24/7 restaurant and one of its dishes. */
async function pickCustomer() {
  return withDb(async (db) => {
    const r = await db.query<{ customer: number; address: number; restaurant: number; dish: number }>(
      `SELECT a.user_id AS customer, a.id AS address, r.id AS restaurant,
              (SELECT min(d.id) FROM dishes d WHERE d.restaurant_id = r.id AND NOT d.is_stopped AND d.price >= 15000) AS dish
       FROM customer_addresses a JOIN restaurants r ON r.zone @> point(a.lng, a.lat) AND r.open_min = 0 AND r.close_min = 1440
       WHERE a.user_id BETWEEN 101 AND 300
         AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = a.user_id AND o.status NOT IN ('delivered', 'cancelled', 'payment_failed'))
         AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND NOT d.is_stopped AND d.price >= 15000)
       ORDER BY random() LIMIT 1`,
    );
    return r.rows[0]!;
  });
}

async function fillCart(ctx: BrowserContext, dish: number) {
  const res = await ctx.request.post("/api/cart", { data: { dishId: dish, qty: 1, replace: true } });
  expect(res.ok()).toBeTruthy();
}

async function newCustomerContexts(browser: Browser, customer: number, n: number) {
  const list: BrowserContext[] = [];
  for (let i = 0; i < n; i++) {
    const ctx = await browser.newContext();
    await login(ctx, customer);
    list.push(ctx);
  }
  return list;
}

test.beforeAll(async ({ browser }) => {
  await expect.poll(async () => (await browser.newContext().then((c) => c.request.get("/api/health"))).status(), { timeout: 60_000 }).toBe(200);
});

test("#1 one cart, Pay on two devices at once -> one order, one charge", async ({ browser }) => {
  const p = await pickCustomer();
  const [phone, laptop] = await newCustomerContexts(browser, p.customer, 2);
  await fillCart(phone!, p.dish);
  const pay = (ctx: BrowserContext) =>
    ctx.request.post("/api/checkout", { data: { addressId: p.address }, headers: { "Idempotency-Key": randomUUID() } }).then(async (r) => ({ status: r.status(), body: (await r.json()) as { orderId: string } }));
  const results = await Promise.all([pay(phone!), pay(laptop!), pay(phone!), pay(laptop!)]);
  expect(results.every((r) => r.status === 200 || r.status === 201)).toBeTruthy();
  const ids = new Set(results.map((r) => r.body.orderId));
  expect(ids.size).toBe(1);
  const orderId = [...ids][0]!;
  const counts = await withDb((db) =>
    db.query<{ orders: number; charges: number }>(
      `SELECT (SELECT count(*)::int FROM orders WHERE customer_id = $1 AND created_at > now() - interval '2 minutes') AS orders,
              (SELECT count(*)::int FROM pay_charges WHERE key = 'order:' || $2) AS charges`,
      [p.customer, orderId],
    ),
  );
  expect(counts.rows[0]).toEqual({ orders: 1, charges: 1 });
});

test("#2 operator cancels with a partial refund typed as «100 грн» -> exactly 100 ₴ is refunded", async ({ browser }) => {
  const p = await pickCustomer();
  const [cust] = await newCustomerContexts(browser, p.customer, 1);
  await fillCart(cust!, p.dish);
  const res = await cust!.request.post("/api/checkout", { data: { addressId: p.address }, headers: { "Idempotency-Key": randomUUID() } });
  const { orderId, total } = (await res.json()) as { orderId: string; total: number };
  expect(total).toBeGreaterThan(10000);

  const op = await browser.newContext();
  await login(op, 1);
  const page = await op.newPage();
  await page.goto(`/orders/${orderId}`);
  await page.getByTestId("op-reason").fill("клієнт попросив, частина страв відсутня");
  await page.getByTestId("op-refund-mode").selectOption("partial");
  await page.getByTestId("op-partial-amount").fill("100 грн");
  await page.getByTestId("op-cancel").click();
  await expect(page.getByText("повернення 100 ₴ поставлено в чергу")).toBeVisible();
  await expect
    .poll(async () => (await withDb((db) => db.query<{ jobs: number[]; provider: number }>(
      `SELECT (SELECT array_agg(amount) FROM refund_jobs WHERE order_id = $1) AS jobs,
              (SELECT coalesce(sum(amount), 0)::int FROM pay_refunds WHERE charge_key = 'order:' || $1) AS provider`, [orderId]))).rows[0], { timeout: 20_000 })
    .toEqual({ jobs: [10000], provider: 10000 });
});

test("#3 /login?next=/\\evil.example stays on the site", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  for (const next of ["/\\evil.example", "//evil.example", "/%5Cevil.example", "https://evil.example"]) {
    await page.goto(`/login?next=${encodeURIComponent(next)}&role=customer`);
    await page.getByTestId("login-101").click();
    await page.waitForURL((u) => u.pathname === "/" , { timeout: 15_000 });
    expect(new URL(page.url()).host).toBe(new URL(test.info().project.use.baseURL!).host);
  }
  // A valid same-site path still works.
  await page.goto(`/login?next=${encodeURIComponent("/orders")}&role=customer`);
  await page.getByTestId("login-101").click();
  await page.waitForURL((u) => u.pathname === "/orders", { timeout: 15_000 });
});

test("#4 support summary shows data no older than a minute", async ({ browser }) => {
  const op = await browser.newContext();
  await login(op, 1);
  const res = await op.request.get("/api/support/reports/summary");
  const s = (await res.json()) as { generatedAt: string };
  expect(Date.now() - Date.parse(s.generatedAt)).toBeLessThan(30_000);
});

test("#6 courier: expired session while offline does not lose track points", async ({ browser }) => {
  const COURIER = 426;
  const courier = await browser.newContext();
  await login(courier, COURIER);
  await courier.request.post("/api/courier/shift", { data: { onShift: true } });
  const page = await courier.newPage();
  await page.goto("/courier");
  await expect(page.getByTestId("shift-toggle")).toHaveText(/Завершити зміну/);
  const startedAt = new Date();

  await courier.setOffline(true);
  const queued = () => page.evaluate(() => new Promise<number>((resolve) => {
    const req = indexedDB.open("delivery-courier");
    req.onsuccess = () => {
      const c = req.result.transaction("outbox").objectStore("outbox").count();
      c.onsuccess = () => resolve(c.result);
    };
  }));
  await expect.poll(queued, { timeout: 30_000 }).toBeGreaterThanOrEqual(3);
  const offlineQueued = await queued();

  await courier.clearCookies(); // session expired while the phone was offline
  await courier.setOffline(false);
  await expect.poll(queued, { timeout: 30_000 }).toBe(0);
  const stored = await withDb((db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM courier_track WHERE courier_id = $1 AND recorded_at >= $2", [COURIER, startedAt]));
  expect(stored.rows[0]!.n).toBeGreaterThanOrEqual(offlineQueued);
  expect((await courier.cookies()).some((c) => c.name === "dsid")).toBeTruthy(); // restored for the same courier
  await courier.request.post("/api/courier/shift", { data: { onShift: false } });
});
