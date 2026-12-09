import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { config } from "./config";
import { log } from "./log";

/**
 * "Slow storage" access layer.
 *
 * Every statement is classified as a read (150 ms) or a write (250 ms) and the artificial
 * latency is applied BEFORE the statement is sent. That way row locks taken by a statement are
 * held only for the real execution time, not for the simulated latency, which keeps hot rows
 * (e.g. the promo-code counter) from becoming a serialisation bottleneck.
 *
 * Every call is logged: name of the query, kind, rows, total ms (latency + execution).
 */
export type Row = QueryResultRow;

export interface Q {
  read<T extends Row = Row>(name: string, sql: string, params?: unknown[]): Promise<T[]>;
  write<T extends Row = Row>(name: string, sql: string, params?: unknown[]): Promise<T[]>;
}

interface Executor {
  query<T extends Row>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
}

const g = globalThis as unknown as { __deliveryPool?: Pool; __deliveryReportPool?: Pool };

export function pool(): Pool {
  if (!g.__deliveryPool) {
    g.__deliveryPool = new Pool({
      connectionString: config.databaseUrl(),
      max: config.dbPoolSize(),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      application_name: `delivery-${config.instanceId()}`,
    });
    g.__deliveryPool.on("error", (e) => log.error("db.pool_error", { error: e.message }));
  }
  return g.__deliveryPool;
}

/** Separate tiny pool for heavy report streaming, so CSV exports never starve the main pool. */
export function reportPool(): Pool {
  if (!g.__deliveryReportPool) {
    g.__deliveryReportPool = new Pool({
      connectionString: config.databaseUrl(),
      max: 2,
      idleTimeoutMillis: 10_000,
      application_name: `delivery-report-${config.instanceId()}`,
    });
    g.__deliveryReportPool.on("error", (e) => log.error("db.report_pool_error", { error: e.message }));
  }
  return g.__deliveryReportPool;
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

async function run<T extends Row>(
  ex: Executor,
  kind: "read" | "write",
  name: string,
  sql: string,
  params: unknown[] | undefined,
  inTx: boolean,
): Promise<T[]> {
  const started = performance.now();
  await sleep(kind === "read" ? config.readDelayMs() : config.writeDelayMs());
  try {
    const res = await ex.query<T>(sql, params);
    if (config.logStorage()) {
      log.info("storage", {
        op: kind,
        query: name,
        rows: res.rowCount ?? res.rows.length,
        ms: Math.round(performance.now() - started),
        tx: inTx || undefined,
      });
    }
    return res.rows;
  } catch (e) {
    log.warn("storage", {
      op: kind,
      query: name,
      ms: Math.round(performance.now() - started),
      error: e instanceof Error ? e.message : String(e),
      code: (e as { code?: string }).code,
    });
    throw e;
  }
}

function makeQ(ex: Executor, inTx: boolean): Q {
  return {
    read: (name, sql, params) => run(ex, "read", name, sql, params, inTx),
    write: (name, sql, params) => run(ex, "write", name, sql, params, inTx),
  };
}

export const db: Q & {
  tx<T>(name: string, fn: (q: Q) => Promise<T>): Promise<T>;
} = {
  ...makeQ(
    { query: <T extends Row>(sql: string, params?: unknown[]) => pool().query<T>(sql, params) },
    false,
  ),
  async tx<T>(name: string, fn: (q: Q) => Promise<T>): Promise<T> {
    const client: PoolClient = await pool().connect();
    const started = performance.now();
    try {
      await client.query("BEGIN");
      const result = await fn(makeQ(client, true));
      await client.query("COMMIT");
      if (config.logStorage()) log.info("storage.tx", { tx: name, ms: Math.round(performance.now() - started), result: "commit" });
      return result;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      log.info("storage.tx", { tx: name, ms: Math.round(performance.now() - started), result: "rollback" });
      throw e;
    } finally {
      client.release();
    }
  },
};

export function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string }).code === "23505";
}
export function isCheckViolation(e: unknown): boolean {
  return (e as { code?: string }).code === "23514";
}
