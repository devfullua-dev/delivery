import { expect, test, type BrowserContext } from "@playwright/test";
import { Client } from "pg";

/**
 * Full stack E2E (docker compose up): customer orders -> restaurant accepts -> courier goes OFFLINE,
 * picks up and delivers (with a photo) while offline, even reloads the page offline -> network comes
 * back -> the queue flushes -> customer sees "delivered".
 */
const DB = process.env.DATABASE_URL ?? "postgres://delivery:delivery@localhost:5440/delivery";
const COURIER = Number(process.env.E2E_COURIER ?? 425);
// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function login(ctx: BrowserContext, userId: number) {
  const res = await ctx.request.post("/api/auth/login", { data: { userId } });
  expect(res.ok()).toBeTruthy();
}

test("order -> kitchen -> offline courier -> delivered", async ({ browser }) => {
  // The stack may still be warming up right after `docker compose up`.
  await expect.poll(async () => (await browser.newContext().then((c) => c.request.get("/api/health"))).status(), { timeout: 60_000 }).toBe(200);
  const db = new Client({ connectionString: DB });
  await db.connect();
  const pick = await db.query<{ customer: number; address: number; restaurant: number; slug: string; dish: number; lat: number; lng: number }>(
    `SELECT a.user_id AS customer, a.id AS address, r.id AS restaurant, r.slug, r.lat, r.lng,
            (SELECT min(d.id) FROM dishes d WHERE d.restaurant_id = r.id AND NOT d.is_stopped) AS dish
     FROM customer_addresses a JOIN restaurants r ON r.zone @> point(a.lng, a.lat) AND r.open_min = 0 AND r.close_min = 1440
     WHERE a.user_id BETWEEN 101 AND 300
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = a.user_id AND o.status NOT IN ('delivered', 'cancelled', 'payment_failed'))
     ORDER BY random() LIMIT 1`,
  );
  const p = pick.rows[0]!;
  // Clean slate for the test courier (previous runs).
  await db.query("UPDATE courier_offers SET state = 'withdrawn' WHERE courier_id = $1 AND state = 'pending'", [COURIER]);
  // An earlier interrupted run may have left the test courier with an active order: cancel it like an operator would.
  const stuck = await db.query<{ id: string }>("SELECT id::text FROM orders WHERE courier_id = $1 AND status IN ('courier_to_restaurant', 'in_transit')", [COURIER]);
  await db.end();
  if (stuck.rows.length) {
    const op = await browser.newContext();
    await login(op, 1);
    for (const o of stuck.rows) await op.request.post(`/api/support/orders/${o.id}/cancel`, { data: { reason: "e2e cleanup", refund: "full" } });
    await op.close();
  }

  const customer = await browser.newContext();
  const kitchen = await browser.newContext();
  // The courier app uses the phone GPS by default: emulate it standing at the restaurant.
  const courier = await browser.newContext({ geolocation: { latitude: p.lat, longitude: p.lng }, permissions: ["geolocation"] });

  // --- courier comes on shift standing at the restaurant (nearest free courier => gets the offer)
  await login(courier, COURIER);
  await courier.request.post("/api/courier/shift", { data: { onShift: true } });
  await courier.request.post("/api/courier/locations", { data: { points: [{ lat: p.lat, lng: p.lng, at: new Date().toISOString() }] } });
  const cPage = await courier.newPage();
  await cPage.goto("/courier");
  await expect(cPage.getByTestId("shift-toggle")).toBeVisible();
  await cPage.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await cPage.reload(); // now controlled by the Service Worker => shell + assets cached

  // --- customer orders
  await login(customer, p.customer);
  const page = await customer.newPage();
  await page.goto(`/r/${p.slug}`);
  await expect(page.locator("h1")).toBeVisible();
  await page.getByTestId(`add-${p.dish}`).click();
  await expect(page.getByTestId("cart")).toBeVisible();
  await page.getByTestId("go-checkout").click();
  await page.getByTestId("checkout-address").selectOption(String(p.address));
  await page.getByTestId("pay-button").dblclick(); // double click must not create two orders
  await page.waitForURL(/\/orders\/\d+/, { timeout: 30_000 });
  const orderId = page.url().split("/").pop()!;
  await expect(page.getByTestId("order-status")).toHaveAttribute("data-status", "accepted");

  // --- restaurant accepts and marks ready
  await login(kitchen, 500 + p.restaurant);
  const k = await kitchen.newPage();
  await k.goto("/kitchen");
  const card = k.getByTestId(`kitchen-order-${orderId}`);
  await card.getByTestId("kitchen-accept").click();
  await expect(page.getByTestId("order-status")).toHaveAttribute("data-status", "cooking");
  await card.getByTestId("kitchen-ready").click();

  // --- courier accepts the offer (online)
  await expect(cPage.getByTestId("offer")).toBeVisible({ timeout: 60_000 });
  await cPage.getByTestId("offer-accept").click();
  await expect(cPage.getByTestId("active-order")).toBeVisible();
  await expect(page.getByTestId("order-status")).toHaveAttribute("data-status", "courier_to_restaurant");

  // --- connection lost: pickup + deliver are queued locally
  await courier.setOffline(true);
  await expect(cPage.getByTestId("net-status")).toHaveText(/офлайн/, { timeout: 20_000 });
  await cPage.getByTestId("pickup").click();
  await expect(cPage.getByTestId("pending-queue")).toContainText("очікує відправки");
  await cPage.getByTestId("deliver-photo").setInputFiles({ name: "door.png", mimeType: "image/png", buffer: PNG });
  await expect(cPage.getByTestId("pending-queue")).toContainText("Доставив");

  // the queue survives a reload while offline (Service Worker shell + IndexedDB)
  await cPage.reload();
  await expect(cPage.getByTestId("pending-queue")).toContainText("Доставив", { timeout: 20_000 });
  await expect(page.getByTestId("order-status")).toHaveAttribute("data-status", "courier_to_restaurant");

  // --- network is back: queue flushes in order, exactly once
  await courier.setOffline(false);
  await expect(cPage.getByTestId("pending-queue")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("order-status")).toHaveAttribute("data-status", "delivered", { timeout: 30_000 });

  // --- after delivery the courier no longer sees customer's phone/address
  const view = await courier.request.get(`/api/orders/${orderId}`);
  const body = (await view.json()) as { customerPhone: string | null; delivery: unknown; status: string };
  expect(body.status).toBe("delivered");
  expect(body.customerPhone).toBeNull();
  expect(body.delivery).toBeNull();
  // and a foreign customer gets 404
  const other = await browser.newContext();
  await login(other, p.customer === 101 ? 102 : 101);
  expect((await other.request.get(`/api/orders/${orderId}`)).status()).toBe(404);

  await courier.request.post("/api/courier/shift", { data: { onShift: false } });
});
