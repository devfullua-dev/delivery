import { Client } from "pg";
import { config } from "../src/lib/config";
import { generate, ID } from "./seed-data";

/**
 * Idempotent seed. Runs inside one transaction guarded by an advisory lock and a
 * `seed_meta` marker, so it can be executed on every start (and by two containers at once)
 * without duplicating anything. The seed talks to PostgreSQL directly (bypassing the
 * artificial "slow storage" latency) because it is an environment-preparation tool, not app traffic.
 */
export const SEED_KEY = "seed_v1";
/** Bumped when restaurant delivery zones in seed-data change; already-seeded databases get the new zones. */
export const ZONES_KEY = "zones_v2";

export async function seed(opts: { databaseUrl?: string; historyOrders?: number } = {}): Promise<boolean> {
  const historyOrders = opts.historyOrders ?? Number(process.env.SEED_HISTORY_ORDERS ?? 50_000);
  const client = new Client({ connectionString: opts.databaseUrl ?? config.databaseUrl() });
  await client.connect();
  const t0 = Date.now();
  try {
    await client.query("SELECT pg_advisory_lock(424243)");
    const done = await client.query("SELECT 1 FROM seed_meta WHERE key = $1", [SEED_KEY]);
    if (done.rowCount) {
      await syncZones(client);
      console.log(JSON.stringify({ evt: "seed.skip", reason: "already seeded" }));
      return false;
    }
    const data = generate();
    await client.query("BEGIN");
    const ins = (table: string, rows: object[]) =>
      client.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json)`, [JSON.stringify(rows)]);

    await ins("restaurants", data.restaurants.map(({ zonePoints: _z, radiusM: _r, ...r }) => r));
    await ins("dishes", data.dishes.map((d) => ({ ...d, is_stopped: false, updated_at: new Date().toISOString() })));
    await ins("users", data.users.map((u) => ({ ...u, created_at: new Date().toISOString() })));
    await ins("customer_addresses", data.addresses);
    await ins("courier_state", data.courierStart.map((c) => ({ ...c, on_shift: false, position_at: null, last_seen_at: null })));
    await client.query(`
      INSERT INTO promo_codes (code, title, kind, value, first_order_only, max_uses) VALUES
        ('FIRST20', '-20% на перше замовлення', 'percent', 20, true, NULL),
        ('MINUS200', '-200 ₴, перші 100 використань', 'fixed', 20000, false, 100)`);

    if (historyOrders > 0) await seedHistory(client, historyOrders);

    await client.query("INSERT INTO seed_meta (key, info) VALUES ($1, '{}') ON CONFLICT DO NOTHING", [ZONES_KEY]);
    await client.query("INSERT INTO seed_meta (key, info) VALUES ($1, $2)", [
      SEED_KEY,
      JSON.stringify({ restaurants: data.restaurants.length, dishes: data.dishes.length, users: data.users.length, historyOrders }),
    ]);
    await client.query("COMMIT");
    console.log(JSON.stringify({ evt: "seed.done", ms: Date.now() - t0, restaurants: data.restaurants.length, dishes: data.dishes.length, users: data.users.length, historyOrders }));
    return true;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await client.query("SELECT pg_advisory_unlock(424243)").catch(() => undefined);
    await client.end();
  }
}

/** Restaurants are generated first and deterministically, so their ids/positions match; only `zone` is rewritten. */
async function syncZones(client: Client): Promise<void> {
  const done = await client.query("SELECT 1 FROM seed_meta WHERE key = $1", [ZONES_KEY]);
  if (done.rowCount) return;
  const zones = generate().restaurants.map((r) => ({ id: r.id, zone: r.zone }));
  await client.query("BEGIN");
  try {
    await client.query(
      `UPDATE restaurants r SET zone = z.zone::polygon FROM json_to_recordset($1::json) AS z(id int, zone text) WHERE r.id = z.id`,
      [JSON.stringify(zones)],
    );
    await client.query("INSERT INTO seed_meta (key, info) VALUES ($1, '{}')", [ZONES_KEY]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
  console.log(JSON.stringify({ evt: "seed.zones_updated", restaurants: zones.length }));
}

/** 50 000 finished orders spread over the last 90 days, generated set-based in SQL (seconds, not minutes). */
async function seedHistory(client: Client, n: number): Promise<void> {
  const historyCustomers = ID.newCustomersFrom - ID.customerFrom; // 150 customers with history
  await client.query(
    `
    CREATE TEMP TABLE h ON COMMIT DROP AS
    SELECT g AS id,
           ${ID.customerFrom} + abs(hashtext('u' || g)) % ${historyCustomers} AS customer_id,
           1 + abs(hashtext('r' || g)) % ${ID.restaurants} AS restaurant_id,
           ${ID.courierFrom} + abs(hashtext('c' || g)) % ${ID.couriers} AS courier_id,
           (abs(hashtext('x' || g)) % 100) < 5 AS cancelled,
           now() - make_interval(secs => 600 + abs(hashtext('t' || g)) % (90 * 86400)) AS created_at,
           18 + abs(hashtext('d' || g)) % 50 AS minutes
    FROM generate_series(1, $1::int) g`,
    [n],
  );
  await client.query(`
    INSERT INTO orders (id, customer_id, restaurant_id, courier_id, status, cancel_reason, delivery_address, delivery_lat,
                        delivery_lng, customer_phone, subtotal, discount, delivery_fee, total, created_at, updated_at, paid_at,
                        accepted_at, ready_at, courier_assigned_at, picked_up_at, delivered_at, cancelled_at, version)
    SELECT h.id, h.customer_id, h.restaurant_id,
           CASE WHEN h.cancelled THEN NULL ELSE h.courier_id END,
           CASE WHEN h.cancelled THEN 'cancelled' ELSE 'delivered' END,
           CASE WHEN h.cancelled THEN (ARRAY['restaurant_timeout','restaurant_rejected','customer_request','operator: клієнт не відповідає'])[1 + h.id % 4] END,
           a.street, a.lat, a.lng, u.phone, 0, 0, 4900, 0,
           h.created_at, h.created_at + make_interval(mins => h.minutes), h.created_at,
           h.created_at + interval '1 minute', h.created_at + make_interval(mins => h.minutes / 2),
           CASE WHEN h.cancelled THEN NULL ELSE h.created_at + make_interval(mins => h.minutes / 2) END,
           CASE WHEN h.cancelled THEN NULL ELSE h.created_at + make_interval(mins => h.minutes * 2 / 3) END,
           CASE WHEN h.cancelled THEN NULL ELSE h.created_at + make_interval(mins => h.minutes) END,
           CASE WHEN h.cancelled THEN h.created_at + interval '3 minutes' END,
           5
    FROM h
    JOIN users u ON u.id = h.customer_id
    JOIN LATERAL (SELECT street, lat, lng FROM customer_addresses ca WHERE ca.user_id = h.customer_id ORDER BY id LIMIT 1) a ON true`);
  await client.query(`
    INSERT INTO order_items (order_id, dish_id, name, price, qty)
    SELECT DISTINCT ON (h.id, d.id) h.id, d.id, d.name, d.price, 1 + abs(hashtext('q' || h.id || k)) % 3
    FROM h
    CROSS JOIN LATERAL generate_series(1, 1 + abs(hashtext('k' || h.id)) % 3) k
    JOIN LATERAL (
      SELECT dd.id, dd.name, dd.price FROM dishes dd WHERE dd.restaurant_id = h.restaurant_id
      ORDER BY dd.id OFFSET abs(hashtext('i' || h.id || '-' || k)) % 15 LIMIT 1
    ) d ON true
    ON CONFLICT DO NOTHING`);
  await client.query(`
    UPDATE orders o SET subtotal = s.sum, total = s.sum + o.delivery_fee, paid_amount = s.sum + o.delivery_fee,
           refund_requested = CASE WHEN o.status = 'cancelled' THEN s.sum + o.delivery_fee ELSE 0 END,
           refunded_amount  = CASE WHEN o.status = 'cancelled' THEN s.sum + o.delivery_fee ELSE 0 END
    FROM (SELECT order_id, sum(price * qty)::int AS sum FROM order_items GROUP BY order_id) s
    WHERE s.order_id = o.id`);
  await client.query(`
    INSERT INTO order_events (order_id, at, kind, from_status, to_status, actor_role, reason, instance)
    SELECT id, created_at, 'status', NULL, 'accepted', 'system', 'seed: payment succeeded', 'seed' FROM orders
    UNION ALL
    SELECT id, updated_at, 'status', CASE WHEN status = 'cancelled' THEN 'accepted' ELSE 'in_transit' END, status,
           CASE WHEN status = 'cancelled' THEN 'system' ELSE 'courier' END, cancel_reason, 'seed' FROM orders`);
  // Every "paid" historical order has its charge at the payment provider (and its refund if it was
  // cancelled), so operators can refund old orders like any other (same rows as migration 005).
  await client.query(`
    INSERT INTO pay_charges (key, order_id, amount, status, refunded, created_at, completed_at)
    SELECT 'order:' || id, id, paid_amount, 'succeeded', LEAST(refunded_amount, paid_amount), created_at, created_at
    FROM orders WHERE paid_amount > 0 ON CONFLICT (key) DO NOTHING`);
  await client.query(`
    INSERT INTO pay_refunds (key, charge_key, amount, status, created_at)
    SELECT 'seed-refund:' || id, 'order:' || id, LEAST(refunded_amount, paid_amount), 'succeeded', updated_at
    FROM orders WHERE refunded_amount > 0 ON CONFLICT (key) DO NOTHING`);
  await client.query(`SELECT setval(pg_get_serial_sequence('orders', 'id'), GREATEST(100000, (SELECT max(id) FROM orders)))`);
}

const isMain = process.argv[1] && /seed\.(ts|mjs|js)$/.test(process.argv[1]);
if (isMain) {
  seed().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
