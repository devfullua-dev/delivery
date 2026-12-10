import { config } from "../config";
import { db } from "../db";
import { isOpenAt } from "../hours";
import { cached, invalidate, onRedisRecovered, publish, tryRedis } from "../redis";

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

export async function listCuisines(): Promise<string[]> {
  return cached("cache:cuisines", 300, async () =>
    (await db.read<{ cuisine: string }>("restaurants.cuisines", "SELECT DISTINCT cuisine FROM restaurants ORDER BY cuisine")).map((r) => r.cuisine),
  );
}

/** Everything search needs, for ALL restaurants — small (dozens of rows) and the same for every client. */
interface CatalogRestaurant extends Omit<RestaurantCard, "is_open" | "matched_dishes"> {
  zone: [number, number][];
  /** Only dishes that are NOT on the stop-list, in menu order. */
  dishes: string[];
}
interface CatalogSnapshot {
  generatedAt: string;
  restaurants: CatalogRestaurant[];
}

/**
 * Search cache design (one shared key instead of one per client coordinates):
 * - `cache:catalog:<ver>` holds the catalog snapshot; `cache:catalog:ver` is bumped (INCR) on every
 *   stop-list / menu / restaurant change, so the next request of ANY instance reads a fresh snapshot;
 * - a copy is memoised in the process while the version is unchanged (no Redis JSON parse per request);
 * - delivery zone, "open now" (clock), name/dish text and cuisine are applied in memory on every
 *   request, so the address does not fragment the cache and opening hours are never stale.
 * Without Redis: process copy lives ≤ 3 s (the other instance cannot tell us about changes).
 */
const CATALOG_VER_KEY = "cache:catalog:ver";
const CATALOG_TTL_SEC = 120;
const MEMO_TTL_MS = 60_000;
const MEMO_TTL_NO_REDIS_MS = 3_000;
const g = globalThis as unknown as { __catalogMemo?: { ver: string; at: number; snap: CatalogSnapshot } };

async function loadCatalog(): Promise<CatalogSnapshot> {
  const generatedAt = new Date().toISOString();
  const rows = await db.read<Omit<CatalogRestaurant, "zone"> & { zone: string }>(
    "restaurants.catalog",
    `SELECT r.id, r.slug, r.name, r.cuisine, r.description, r.address, r.rating::float AS rating, r.prep_minutes,
            r.open_min, r.close_min, r.lat, r.lng, r.zone::text AS zone,
            ARRAY(SELECT d.name FROM dishes d WHERE d.restaurant_id = r.id AND NOT d.is_stopped ORDER BY d.id) AS dishes
       FROM restaurants r ORDER BY r.id`,
  );
  return { generatedAt, restaurants: rows.map((r) => ({ ...r, zone: parsePolygon(r.zone) })) };
}

export async function catalogSnapshot(): Promise<CatalogSnapshot> {
  const ver = await tryRedis("catalog.ver", async (r) => (await r.get(CATALOG_VER_KEY)) ?? "0", null);
  const memo = g.__catalogMemo;
  const now = Date.now();
  if (memo && memo.ver === (ver ?? "no-redis") && now - memo.at < (ver === null ? MEMO_TTL_NO_REDIS_MS : MEMO_TTL_MS)) return memo.snap;
  const snap = await cached(`cache:catalog:${ver ?? "local"}`, CATALOG_TTL_SEC, loadCatalog);
  g.__catalogMemo = { ver: ver ?? "no-redis", at: now, snap };
  return snap;
}

/** Drop every cached view of the catalog (all instances): stop-list, prices, hours, zones. */
export async function catalogChanged(): Promise<void> {
  g.__catalogMemo = undefined;
  await tryRedis("catalog.bump", (r) => r.incr(CATALOG_VER_KEY), 0);
}
// Changes made while Redis was down never bumped the version: start from a clean slate.
onRedisRecovered(() => void catalogChanged());

/** Ray casting; polygon points are [lng, lat] (the same as PostgreSQL `zone @> point(lng, lat)`). */
export function inZone(zone: [number, number][], lng: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = zone.length - 1; i < zone.length; j = i++) {
    const [xi, yi] = zone[i]!;
    const [xj, yj] = zone[j]!;
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Restaurants that are OPEN right now (and, with a point, deliver there), filtered by name / dish and
 * cuisine. Dishes on the stop-list neither match nor show up as "found dishes". Served from the shared
 * catalog snapshot: a cache hit costs no storage read.
 */
export async function searchRestaurants(p: { point: { lat: number; lng: number } | null; q: string; cuisine: string }, now = new Date()): Promise<RestaurantCard[]> {
  const snap = await catalogSnapshot();
  const tz = config.timezone();
  const q = p.q.trim().toLocaleLowerCase("uk");
  const out: RestaurantCard[] = [];
  for (const r of snap.restaurants) {
    if (p.cuisine && r.cuisine !== p.cuisine) continue;
    if (!isOpenAt(r.open_min, r.close_min, now, tz)) continue;
    if (p.point && !inZone(r.zone, p.point.lng, p.point.lat)) continue;
    let matched: string[] | null = null;
    if (q) {
      matched = r.dishes.filter((d) => d.toLocaleLowerCase("uk").includes(q)).slice(0, 3);
      if (matched.length === 0 && !r.name.toLocaleLowerCase("uk").includes(q)) continue;
    }
    const { zone: _zone, dishes: _dishes, ...card } = r;
    out.push({ ...card, is_open: true, matched_dishes: matched });
  }
  return out.sort((a, b) => b.rating - a.rating || a.id - b.id);
}

function parsePolygon(s: string): [number, number][] {
  const nums = s.match(/-?\d+(\.\d+)?/g) ?? [];
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) out.push([Number(nums[i]), Number(nums[i + 1])]);
  return out;
}

export const menuCacheKey = (slug: string) => `cache:menu:${slug}`;

/**
 * Restaurant + full menu. The cached part has no time-dependent fields; `is_open` is computed from the
 * clock on every call (no "open/closed" lag), and menu changes invalidate the key explicitly.
 */
export async function getRestaurant(slug: string, now = new Date()): Promise<RestaurantDetails | null> {
  const r = await cached(menuCacheKey(slug), 60, async () => {
    const rows = await db.read<Omit<RestaurantDetails, "zone" | "dishes" | "is_open"> & { zone: string; dishes: Dish[] }>(
      "restaurants.withMenu",
      `SELECT r.id, r.slug, r.name, r.cuisine, r.description, r.address, r.rating::float AS rating, r.prep_minutes,
              r.open_min, r.close_min, r.lat, r.lng, r.zone::text AS zone,
              COALESCE((SELECT json_agg(json_build_object('id', d.id, 'restaurant_id', d.restaurant_id, 'name', d.name,
                 'description', d.description, 'category', d.category, 'price', d.price, 'is_stopped', d.is_stopped) ORDER BY d.category, d.id)
                 FROM dishes d WHERE d.restaurant_id = r.id), '[]'::json) AS dishes
       FROM restaurants r WHERE r.slug = $1`,
      [slug],
    );
    const row = rows[0];
    return row ? { ...row, zone: parsePolygon(row.zone) } : null;
  });
  return r ? { ...r, is_open: isOpenAt(r.open_min, r.close_min, now, config.timezone()) } : null;
}

export async function restaurantSlug(id: number): Promise<string | null> {
  const rows = await db.read<{ slug: string }>("restaurants.slug", "SELECT slug FROM restaurants WHERE id = $1", [id]);
  return rows[0]?.slug ?? null;
}

/** Called after stop-list / price / hours changes: drop caches and push a live event to every open menu & cart. */
export async function menuChanged(restaurantId: number, change: Record<string, unknown>): Promise<void> {
  const slug = await restaurantSlug(restaurantId);
  if (slug) await invalidate(menuCacheKey(slug));
  await catalogChanged();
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
