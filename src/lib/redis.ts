import { Redis } from "ioredis";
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
};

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
    if (g.__redisWasDown) log.info("redis.recovered", { conn: name });
    g.__redisWasDown = false;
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

/** Read-through JSON cache with TTL; transparently bypassed when Redis is unavailable. */
export async function cached<T>(key: string, ttlSec: number, load: () => Promise<T>): Promise<T> {
  const hit = await tryRedis("cache.get", (r) => r.get(key), null);
  if (hit) {
    try {
      return JSON.parse(hit) as T;
    } catch {
      /* fallthrough */
    }
  }
  const value = await load();
  await tryRedis("cache.set", (r) => r.set(key, JSON.stringify(value), "EX", ttlSec), null);
  return value;
}

export async function invalidate(...keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  await tryRedis("cache.del", (r) => r.del(...keys), 0);
}
