import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { config } from "./config";
import { errMessage, log } from "./log";

/**
 * Redis is used ONLY for speed and live updates (pub/sub fan-out between instances, latest
 * courier positions, short read-through caches). It is never the source of truth: every
 * integrity guarantee (exactly-once promo / payment / refund / courier assignment / timers)
 * is anchored in PostgreSQL. When Redis is down, commands fail fast (no offline queue) and
 * callers fall back to PostgreSQL or to client polling; ioredis reconnects on its own.
 */
const g = globalThis as unknown as {
  __redis?: Redis;
  __redisSub?: Redis;
  __bus?: EventEmitter;
  __redisWasDown?: boolean;
  __redisRecoverHooks?: Set<() => void>;
  __cacheInflight?: Map<string, Promise<unknown>>;
};

/** Run `fn` every time the Redis connection comes back after an outage (e.g. to drop caches written before it). */
export function onRedisRecovered(fn: () => void): void {
  (g.__redisRecoverHooks ??= new Set()).add(fn);
}

function make(name: string, extra: { autoResubscribe?: boolean } = {}): Redis {
  const r = new Redis(config.redisUrl(), {
    ...extra,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 1500,
    retryStrategy: (times) => Math.min(250 * times, 3000),
    lazyConnect: false,
  });
  r.on("ready", () => {
    const wasDown = g.__redisWasDown === true;
    g.__redisWasDown = false;
    if (wasDown) {
      log.info("redis.recovered", { conn: name });
      if (name === "cmd") for (const fn of g.__redisRecoverHooks ?? []) fn();
    }
  });
  r.on("error", (e: Error) => {
    if (!g.__redisWasDown) log.warn("redis.unavailable", { conn: name, error: e.message });
    g.__redisWasDown = true;
  });
  return r;
}

export function redis(): Redis {
  if (!g.__redis) g.__redis = make("cmd");
  return g.__redis;
}

export function redisReady(): boolean {
  return redis().status === "ready";
}

/** Run a Redis operation; on any failure return the fallback instead of throwing. */
export async function tryRedis<T>(op: string, fn: (r: Redis) => Promise<T>, fallback: T): Promise<T> {
  const r = redis();
  if (r.status !== "ready") return fallback;
  try {
    return await fn(r);
  } catch (e) {
    log.warn("redis.op_failed", { op, error: errMessage(e) });
    return fallback;
  }
}

// ---------------------------------------------------------------- pub/sub fan-out

export interface LiveEvent {
  type: string;
  [k: string]: unknown;
}

function bus(): EventEmitter {
  if (!g.__bus) {
    g.__bus = new EventEmitter();
    g.__bus.setMaxListeners(0);
    // (Re)subscribe on every "ready": covers the first connect and every reconnect after a Redis outage.
    const sub = make("sub", { autoResubscribe: false });
    g.__redisSub = sub;
    sub.on("ready", () => {
      sub.psubscribe("ev:*").catch((e: unknown) => log.warn("redis.psubscribe_failed", { error: errMessage(e) }));
    });
    sub.on("pmessage", (_pattern: string, channel: string, message: string) => {
      try {
        g.__bus?.emit(channel.slice(3), JSON.parse(message) as LiveEvent);
      } catch {
        /* ignore malformed */
      }
    });
  }
  return g.__bus;
}

/**
 * Publish a live event to a topic on all instances. With Redis down the event is delivered
 * only to subscribers of this instance; clients compensate with polling (see useLive).
 */
export async function publish(topic: string, event: LiveEvent): Promise<void> {
  const b = bus();
  const ok = await tryRedis("publish", async (r) => {
    await r.publish(`ev:${topic}`, JSON.stringify(event));
    return true;
  }, false);
  if (!ok) b.emit(topic, event);
}

export function subscribe(topic: string, fn: (e: LiveEvent) => void): () => void {
  const b = bus();
  b.on(topic, fn);
  return () => {
    b.off(topic, fn);
  };
}

const MISS = Symbol("miss");
const LOCK_TTL_MS = 5000;
const WAIT_STEP_MS = 25;

async function getJSON<T>(key: string): Promise<T | typeof MISS> {
  const hit = await tryRedis("cache.get", (r) => r.get(key), null);
  if (hit === null) return MISS;
  try {
    return JSON.parse(hit) as T;
  } catch {
    return MISS;
  }
}

/**
 * Read-through JSON cache with TTL and request coalescing (single-flight):
 * - N concurrent misses of the same key in one process share ONE load (in-flight promise);
 * - across instances, only the holder of `lock:<key>` (SET NX PX) loads; the others wait for the
 *   value to appear in Redis (up to the lock TTL) instead of hitting the slow storage too;
 * - Redis down => no shared cache, but in-process coalescing still applies.
 * Logs `cache.load` (ms of the real load) and `cache.coalesced` (who waited instead of loading).
 */
export async function cached<T>(key: string, ttlSec: number, load: () => Promise<T>): Promise<T> {
  const hit = await getJSON<T>(key);
  if (hit !== MISS) return hit;
  const inflight = (g.__cacheInflight ??= new Map());
  const running = inflight.get(key);
  if (running) {
    log.info("cache.coalesced", { key, scope: "process" });
    return running as Promise<T>;
  }
  const p = loadOnce(key, ttlSec, load).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function loadOnce<T>(key: string, ttlSec: number, load: () => Promise<T>): Promise<T> {
  const lockKey = `lock:${key}`;
  const token = randomUUID();
  const started = Date.now();
  const got = await tryRedis("cache.lock", (r) => r.set(lockKey, token, "PX", LOCK_TTL_MS, "NX"), "no-redis" as const);
  if (got === null) {
    // Another instance is loading this key right now: wait for its result.
    while (Date.now() - started < LOCK_TTL_MS) {
      await new Promise((r) => setTimeout(r, WAIT_STEP_MS));
      const v = await getJSON<T>(key);
      if (v !== MISS) {
        log.info("cache.coalesced", { key, scope: "instances", ms: Date.now() - started });
        return v;
      }
      if (!redisReady()) break;
    }
  }
  try {
    const value = await load();
    await tryRedis("cache.set", (r) => r.set(key, JSON.stringify(value), "EX", ttlSec), null);
    log.info("cache.load", { key, ms: Date.now() - started, shared: got === "OK" });
    return value;
  } finally {
    if (got === "OK") {
      await tryRedis("cache.unlock", (r) => r.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0", 1, lockKey, token), 0);
    }
  }
}

export async function invalidate(...keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  await tryRedis("cache.del", (r) => r.del(...keys), 0);
}
