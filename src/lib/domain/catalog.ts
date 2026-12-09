import { config } from "../config";
import { db } from "../db";
import { cached, invalidate, publish } from "../redis";

export interface RestaurantCard {
  id: number;
  slug: string;
  name: string;
  cuisine: string;
  description: string;
  address: string;
  rating: number;
  prep_minutes: number;
  open_min: number;
  close_min: number;
  lat: number;
  lng: number;
  is_open: boolean;
  matched_dishes: string[] | null;
}

export interface Dish {
  id: number;
  restaurant_id: number;
  name: string;
  description: string;
  category: string;
  price: number;
  is_stopped: boolean;
}

export interface RestaurantDetails extends Omit<RestaurantCard, "matched_dishes"> {
  zone: [number, number][];
  dishes: Dish[];
}

const OPEN_SQL = `(CASE
   WHEN r.open_min = 0 AND r.close_min = 1440 THEN true
   WHEN r.open_min < r.close_min THEN m.now_min >= r.open_min AND m.now_min < r.close_min
   ELSE m.now_min >= r.open_min OR m.now_min < r.close_min END)`;
const NOW_MIN_SQL = `(SELECT (extract(hour FROM now() AT TIME ZONE $1) * 60 + extract(minute FROM now() AT TIME ZONE $1))::int AS now_min) m`;

export async function listCuisines(): Promise<string[]> {
  return cached("cache:cuisines", 300, async () =>
    (await db.read<{ cuisine: string }>("restaurants.cuisines", "SELECT DISTINCT cuisine FROM restaurants ORDER BY cuisine")).map((r) => r.cuisine),
  );
}

/**
 * Restaurants that are open right now and deliver to the given point (polygon containment is
 * checked by PostgreSQL: `zone @> point(lng, lat)`), filtered by name / dish and cuisine.
 */
export async function searchRestaurants(p: { point: { lat: number; lng: number } | null; q: string; cuisine: string }): Promise<RestaurantCard[]> {
  const params: unknown[] = [config.timezone()];
  const where: string[] = [];
  if (p.point) {
    params.push(p.point.lng, p.point.lat);
    where.push(`r.zone @> point($${params.length - 1}, $${params.length})`);
    where.push(OPEN_SQL);
  }
  let matched = "NULL::text[]";
  if (p.q) {
    params.push(`%${p.q.replace(/[%_\\]/g, "\\$&")}%`);
    const i = params.length;
    where.push(`(r.name ILIKE $${i} OR EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.name ILIKE $${i}))`);
    matched = `ARRAY(SELECT d.name FROM dishes d WHERE d.restaurant_id = r.id AND d.name ILIKE $${i} ORDER BY d.id LIMIT 3)`;
  }
  if (p.cuisine) {
    params.push(p.cuisine);
    where.push(`r.cuisine = $${params.length}`);
  }
  const key = `cache:search:${JSON.stringify([p.point, p.q.toLowerCase(), p.cuisine])}`;
  // Short TTL: opening hours change once a minute at most; menu changes invalidate explicitly.
  return cached(key, 20, () =>
    db.read<RestaurantCard>(
      "restaurants.search",
      `SELECT r.id, r.slug, r.name, r.cuisine, r.description, r.address, r.rating::float AS rating, r.prep_minutes,
              r.open_min, r.close_min, r.lat, r.lng, ${OPEN_SQL} AS is_open, ${matched} AS matched_dishes
       FROM restaurants r, ${NOW_MIN_SQL}
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY ${OPEN_SQL} DESC, r.rating DESC, r.id`,
      params,
    ),
  );
}

function parsePolygon(s: string): [number, number][] {
  const nums = s.match(/-?\d+(\.\d+)?/g) ?? [];
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) out.push([Number(nums[i]), Number(nums[i + 1])]);
  return out;
}

export const menuCacheKey = (slug: string) => `cache:menu:${slug}`;

export async function getRestaurant(slug: string): Promise<RestaurantDetails | null> {
  return cached(menuCacheKey(slug), 30, async () => {
    const rows = await db.read<Omit<RestaurantDetails, "zone" | "dishes"> & { zone: string; dishes: Dish[] }>(
      "restaurants.withMenu",
      `SELECT r.id, r.slug, r.name, r.cuisine, r.description, r.address, r.rating::float AS rating, r.prep_minutes,
              r.open_min, r.close_min, r.lat, r.lng, r.zone::text AS zone, ${OPEN_SQL} AS is_open,
              COALESCE((SELECT json_agg(json_build_object('id', d.id, 'restaurant_id', d.restaurant_id, 'name', d.name,
                 'description', d.description, 'category', d.category, 'price', d.price, 'is_stopped', d.is_stopped) ORDER BY d.category, d.id)
                 FROM dishes d WHERE d.restaurant_id = r.id), '[]'::json) AS dishes
       FROM restaurants r, ${NOW_MIN_SQL} WHERE r.slug = $2`,
      [config.timezone(), slug],
    );
    const r = rows[0];
    if (!r) return null;
    return { ...r, zone: parsePolygon(r.zone) };
  });
}

export async function restaurantSlug(id: number): Promise<string | null> {
  const rows = await db.read<{ slug: string }>("restaurants.slug", "SELECT slug FROM restaurants WHERE id = $1", [id]);
  return rows[0]?.slug ?? null;
}

/** Called after stop-list / price changes: drop caches and push a live event to every open menu & cart. */
export async function menuChanged(restaurantId: number, change: Record<string, unknown>): Promise<void> {
  const slug = await restaurantSlug(restaurantId);
  if (slug) await invalidate(menuCacheKey(slug));
  await publish(`menu:${restaurantId}`, { type: "menu", restaurantId, ...change });
}

export function formatHours(open: number, close: number): string {
  if (open === 0 && close === 1440) return "цілодобово";
  const f = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return `${f(open)}–${f(close)}`;
}

export interface DeliveryAddress {
  id: number;
  label: string;
  street: string;
  in_zone: boolean;
}

/** Customer's addresses, each flagged whether `restaurantId` delivers there (`in_zone` is false when there is no restaurant). */
export async function addressesForRestaurant(customerId: number, restaurantId: number | null): Promise<DeliveryAddress[]> {
  return db.read<DeliveryAddress>(
    "customer_addresses.withZone",
    `SELECT a.id, a.label, a.street, COALESCE(r.zone @> point(a.lng, a.lat), false) AS in_zone
       FROM customer_addresses a LEFT JOIN restaurants r ON r.id = $2
      WHERE a.user_id = $1 ORDER BY a.id`,
    [customerId, restaurantId],
  );
}
