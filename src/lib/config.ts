import { SUMMARY_MAX_AGE_SEC_DEFAULT } from "./summary-freshness";

/**
 * Centralised runtime configuration. Values are read lazily (functions) so tests and
 * scripts can override process.env before the first call.
 */
function num(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
}

export const config = {
  databaseUrl: () => process.env.DATABASE_URL ?? "postgres://delivery:delivery@localhost:5440/delivery",
  redisUrl: () => process.env.REDIS_URL ?? "redis://localhost:6390",
  sessionSecret: () => process.env.SESSION_SECRET ?? "dev-only-secret-change-me",
  instanceId: () => process.env.INSTANCE_ID ?? `local-${process.pid}`,
  readDelayMs: () => num("STORAGE_READ_DELAY_MS", 150),
  writeDelayMs: () => num("STORAGE_WRITE_DELAY_MS", 250),
  paymentLatencyMs: () => num("PAYMENT_LATENCY_MS", 1500),
  paymentFailRate: () => Math.min(1, Math.max(0, num("PAYMENT_FAIL_RATE", 0))),
  restaurantTimeoutMs: () => num("RESTAURANT_TIMEOUT_MS", 180_000),
  courierOfferTimeoutMs: () => num("COURIER_OFFER_TIMEOUT_MS", 30_000),
  workersEnabled: () => (process.env.WORKERS_ENABLED ?? "true") !== "false",
  workerTickMs: () => num("WORKER_TICK_MS", 1000),
  uploadDir: () => process.env.UPLOAD_DIR ?? "./data/uploads",
  dbPoolSize: () => num("DB_POOL_SIZE", 25),
  logStorage: () => (process.env.LOG_STORAGE ?? "true") !== "false",
  timezone: () => process.env.APP_TIMEZONE ?? "Europe/Kyiv",
  /** Max age of the cached daily summary, measured from its generatedAt (see summary-freshness.ts). */
  summaryMaxAgeSec: () => Math.min(25, Math.max(1, num("SUMMARY_MAX_AGE_SEC", SUMMARY_MAX_AGE_SEC_DEFAULT))),
};
