import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { catalogChanged, getRestaurant, inZone, menuCacheKey, searchRestaurants } from "@/lib/domain/catalog";
import { updateDish } from "@/lib/domain/kitchen";
import { isOpenAt } from "@/lib/hours";
import { cached, invalidate, redis, redisReady, tryRedis } from "@/lib/redis";
import { R1, sleep } from "./helpers";

/** Storage reads by query name while `fn` runs. */
async function readsDuring<T>(fn: () => Promise<T>): Promise<{ result: T; reads: string[] }> {
  const spy = vi.spyOn(db, "read");
  try {
    const result = await fn();
    return { result, reads: spy.mock.calls.map((c) => c[0]) };
  } finally {
    spy.mockRestore();
  }
}

const kyiv = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00+02:00`); // Kyiv winter time = UTC+2

let restaurant: { id: number; slug: string; lat: number; lng: number; open_min: number; close_min: number; name: string };
beforeEach(async () => {
  redis();
  for (let i = 0; i < 100 && !redisReady(); i++) await sleep(50); // the first test must not run before Redis connects
  [restaurant] = (await db.read<typeof restaurant>("t", "SELECT id, slug, lat, lng, open_min, close_min, name FROM restaurants WHERE id = $1", [R1])) as [typeof restaurant];
  await catalogChanged();
});
afterEach(async () => {
  await db.write("t", "UPDATE restaurants SET open_min = $2, close_min = $3 WHERE id = $1", [restaurant.id, restaurant.open_min, restaurant.close_min]);
  await db.write("t", "UPDATE dishes SET is_stopped = false WHERE restaurant_id = $1", [R1]);
  await catalogChanged();
  await invalidate(menuCacheKey(restaurant.slug));
});

describe("#11 search cache does not depend on the client's coordinates", () => {
  it("100 different addresses, filters in memory: one storage read in total", async () => {
    const { result, reads } = await readsDuring(async () => {
      const out = [];
      for (let i = 0; i < 100; i++) {
        out.push(await searchRestaurants({ point: { lat: restaurant.lat + (i - 50) / 5000, lng: restaurant.lng + (i % 7) / 3000 }, q: "", cuisine: "" }));
      }
      return out;
    });
    expect(reads.filter((r) => r.startsWith("restaurants."))).toEqual(["restaurants.catalog"]);
    expect(result.every((list) => list.some((r) => r.id === restaurant.id))).toBe(true);
  });

  it("zone filter is still per address (point outside the zone)", async () => {
    const far = await searchRestaurants({ point: { lat: 51.5, lng: -0.12 }, q: "", cuisine: "" }); // London
    expect(far).toEqual([]);
    const [zone] = await db.read<{ inside: boolean }>("t", "SELECT zone @> point($2, $3) AS inside FROM restaurants WHERE id = $1", [restaurant.id, restaurant.lng, restaurant.lat]);
    expect(zone!.inside).toBe(true);
  });

  it("JS polygon test agrees with PostgreSQL on a grid of points", async () => {
    const snap = await db.read<{ zone: string }>("t", "SELECT zone::text AS zone FROM restaurants WHERE id = $1", [restaurant.id]);
    const pts = (snap[0]!.zone.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
    const poly: [number, number][] = [];
    for (let i = 0; i + 1 < pts.length; i += 2) poly.push([pts[i]!, pts[i + 1]!]);
    const checks: { lng: number; lat: number }[] = [];
    for (let dx = -10; dx <= 10; dx++) for (let dy = -10; dy <= 10; dy++) checks.push({ lng: restaurant.lng + dx / 150, lat: restaurant.lat + dy / 250 + 0.0001 });
    const pg = await db.read<{ i: number; inside: boolean }>(
      "t",
      `SELECT i::int, r.zone @> point(p.lng, p.lat) AS inside FROM restaurants r,
         unnest($2::float8[], $3::float8[]) WITH ORDINALITY AS p(lng, lat, i) WHERE r.id = $1 ORDER BY i`,
      [restaurant.id, checks.map((c) => c.lng), checks.map((c) => c.lat)],
    );
    expect(pg.map((r) => inZone(poly, checks[r.i - 1]!.lng, checks[r.i - 1]!.lat))).toEqual(pg.map((r) => r.inside));
  });
});

describe("#8 search shows only open restaurants and dishes that are not stopped", () => {
  it("a restaurant closed by its hours disappears at once (no cache lag), and comes back when open", async () => {
    await db.write("t", "UPDATE restaurants SET open_min = 600, close_min = 1320 WHERE id = $1", [restaurant.id]); // 10:00–22:00
    await catalogChanged();
    const p = { point: { lat: restaurant.lat, lng: restaurant.lng }, q: "", cuisine: "" };
    expect((await searchRestaurants(p, kyiv("21:59"))).some((r) => r.id === restaurant.id)).toBe(true);
    expect((await searchRestaurants(p, kyiv("22:00"))).some((r) => r.id === restaurant.id)).toBe(false); // same cached snapshot
    expect((await searchRestaurants({ ...p, point: null }, kyiv("23:30"))).some((r) => r.id === restaurant.id)).toBe(false);
    expect((await searchRestaurants(p, kyiv("10:00"))).some((r) => r.id === restaurant.id)).toBe(true);
  });

  it("stop-listed dish is not found and not shown right after the kitchen stops it", async () => {
    const [dish] = await db.read<{ id: number; name: string }>("t", "SELECT id, name FROM dishes WHERE restaurant_id = $1 ORDER BY id LIMIT 1", [R1]);
    const q = { point: null, q: dish!.name, cuisine: "" };
    const before = await searchRestaurants(q);
    expect(before.find((r) => r.id === R1)?.matched_dishes).toContain(dish!.name);
    await updateDish(R1, dish!.id, { isStopped: true }); // invalidates via catalog version
    const after = await searchRestaurants(q);
    expect(after.find((r) => r.id === R1)?.matched_dishes ?? []).not.toContain(dish!.name);
    const menu = await getRestaurant(restaurant.slug);
    expect(menu!.dishes.find((d) => d.id === dish!.id)?.is_stopped).toBe(true);
  });

  it("a version bump from another instance is seen even with a warm in-process copy", async () => {
    await searchRestaurants({ point: null, q: "", cuisine: "" }); // warm memo
    await db.write("t", "UPDATE restaurants SET open_min = 1, close_min = 2 WHERE id = $1", [restaurant.id]);
    await tryRedis("t", (r) => r.incr("cache:catalog:ver"), 0); // what catalogChanged() does on app2
    expect((await searchRestaurants({ point: null, q: "", cuisine: "" }, kyiv("12:00"))).some((r) => r.id === restaurant.id)).toBe(false);
  });
});

describe("#9 menu page open/closed is computed from the clock, not cached", () => {
  it("same cached menu, different time => different status; no extra storage read", async () => {
    await db.write("t", "UPDATE restaurants SET open_min = 600, close_min = 1320 WHERE id = $1", [restaurant.id]);
    await invalidate(menuCacheKey(restaurant.slug));
    const { result, reads } = await readsDuring(async () => [
      await getRestaurant(restaurant.slug, kyiv("21:59")),
      await getRestaurant(restaurant.slug, kyiv("22:00")),
      await getRestaurant(restaurant.slug, kyiv("09:59")),
    ]);
    expect(result.map((r) => r?.is_open)).toEqual([true, false, false]);
    expect(reads.filter((r) => r === "restaurants.withMenu")).toHaveLength(1);
  });

  it("opening hours helper: day ranges, past-midnight ranges, 24/7", () => {
    expect(isOpenAt(600, 1320, kyiv("10:00"), "Europe/Kyiv")).toBe(true);
    expect(isOpenAt(600, 1320, kyiv("22:00"), "Europe/Kyiv")).toBe(false);
    expect(isOpenAt(1080, 120, kyiv("01:59"), "Europe/Kyiv")).toBe(true);
    expect(isOpenAt(1080, 120, kyiv("02:00"), "Europe/Kyiv")).toBe(false);
    expect(isOpenAt(0, 1440, kyiv("03:00"), "Europe/Kyiv")).toBe(true);
  });
});

describe("#10 request coalescing (single-flight)", () => {
  it("N concurrent misses of one key => one storage read", async () => {
    await catalogChanged();
    const { result, reads } = await readsDuring(() =>
      Promise.all(Array.from({ length: 50 }, (_, i) => searchRestaurants({ point: { lat: restaurant.lat + i / 10000, lng: restaurant.lng }, q: "", cuisine: "" }))),
    );
    expect(reads.filter((r) => r === "restaurants.catalog")).toHaveLength(1);
    expect(new Set(result.map((r) => r.length)).size).toBe(1);
  });

  it("menu: 30 concurrent misses => one read", async () => {
    await invalidate(menuCacheKey(restaurant.slug));
    const { reads } = await readsDuring(() => Promise.all(Array.from({ length: 30 }, () => getRestaurant(restaurant.slug))));
    expect(reads.filter((r) => r === "restaurants.withMenu")).toHaveLength(1);
  });

  it("another instance holding the load lock: we wait for its value instead of reading storage", async () => {
    const key = `cache:test:${Date.now()}`;
    await tryRedis("t", (r) => r.set(`lock:${key}`, "other-instance", "PX", 5000), null);
    const load = vi.fn(async () => "from-this-instance");
    setTimeout(() => void tryRedis("t", (r) => r.set(key, JSON.stringify("from-other-instance"), "EX", 10), null), 200);
    const values = await Promise.all([cached(key, 10, load), cached(key, 10, load)]);
    expect(values).toEqual(["from-other-instance", "from-other-instance"]);
    expect(load).not.toHaveBeenCalled();
  });

  it("if the other instance dies with the lock, we load after the lock expires (no deadlock)", async () => {
    const key = `cache:test:dead:${Date.now()}`;
    await tryRedis("t", (r) => r.set(`lock:${key}`, "dead", "PX", 300), null);
    const t0 = Date.now();
    expect(await cached(key, 10, async () => "mine")).toBe("mine");
    expect(Date.now() - t0).toBeLessThan(6000);
    await sleep(10);
  });
});
