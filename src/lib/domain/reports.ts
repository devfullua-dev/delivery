import type { PoolClient } from "pg";
import { config } from "../config";
import { reportPool, db } from "../db";
import { log } from "../log";
import { tryRedis } from "../redis";
import { formatZoned, periodRange, REPORT_ORDERS_SQL } from "../report-period";

const BATCH = 2000;
const COLUMNS = ["id", "created_at", "status", "restaurant", "customer_id", "courier_id", "subtotal_uah", "discount_uah", "total_uah", "refunded_uah", "promo_code", "cancel_reason", "delivered_at", "delivery_minutes"];

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = v instanceof Date ? formatZoned(v, config.timezone()) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Streaming CSV export. A server-side cursor is read in batches of 2000 rows ON DEMAND (pull-based
 * ReadableStream => back-pressure): memory stays O(batch) no matter whether it is 50 or 500 000 rows.
 * The header is flushed immediately so the download starts at once. A dedicated 2-connection pool
 * keeps exports from starving regular traffic; the transaction is READ ONLY / REPEATABLE READ to get a
 * consistent snapshot.
 */
export function ordersCsvStream(fromDate: string, toDate: string): ReadableStream<Uint8Array> {
  // Same day boundaries and the same order set as the daily summary (see report-period.ts).
  const { start: from, end: to } = periodRange(fromDate, toDate, config.timezone());
  const enc = new TextEncoder();
  let client: PoolClient | null = null;
  let rowsSent = 0;
  const started = performance.now();
  const close = async () => {
    if (!client) return;
    const c = client;
    client = null;
    await c.query("ROLLBACK").catch(() => undefined);
    c.release();
  };
  return new ReadableStream<Uint8Array>(
    {
      async start(controller) {
        controller.enqueue(enc.encode("﻿" + COLUMNS.join(",") + "\n"));
      },
      async pull(controller) {
        try {
          if (!client) {
            if (rowsSent === -1) return;
            client = await reportPool().connect();
            await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
            await client.query(
              `DECLARE export_cur NO SCROLL CURSOR FOR
               SELECT o.id, o.created_at, o.status, r.name, o.customer_id, o.courier_id,
                      round(o.subtotal / 100.0, 2), round(o.discount / 100.0, 2), round(o.total / 100.0, 2), round(o.refunded_amount / 100.0, 2),
                      o.promo_code, o.cancel_reason, o.delivered_at,
                      CASE WHEN o.delivered_at IS NOT NULL THEN round(extract(epoch FROM o.delivered_at - o.created_at) / 60.0, 1) END
               FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
               WHERE o.created_at >= $1 AND o.created_at < $2 AND ${REPORT_ORDERS_SQL} ORDER BY o.id`.replace(/\$1/g, `'${from.toISOString()}'`).replace(/\$2/g, `'${to.toISOString()}'`),
            );
          }
          await new Promise((r) => setTimeout(r, config.readDelayMs()));
          const t = performance.now();
          const res = await client.query({ text: `FETCH ${BATCH} FROM export_cur`, rowMode: "array" });
          if (config.logStorage()) log.info("storage", { op: "read", query: "reports.export.fetch", rows: res.rowCount, ms: Math.round(performance.now() - t + config.readDelayMs()) });
          if (!res.rows.length) {
            await close();
            rowsSent = -1;
            log.info("report.export_done", { ms: Math.round(performance.now() - started) });
            controller.close();
            return;
          }
          let chunk = "";
          for (const row of res.rows as unknown[][]) chunk += row.map(csvCell).join(",") + "\n";
          rowsSent += res.rows.length;
          controller.enqueue(enc.encode(chunk));
        } catch (e) {
          await close();
          controller.error(e);
        }
      },
      async cancel() {
        log.info("report.export_cancelled", { rowsSent });
        await close();
      },
    },
    { highWaterMark: 1 },
  );
}

export interface DailySummary {
  date: string;
  generatedAt: string;
  orders: number;
  delivered: number;
  cancelled: number;
  active: number;
  revenue: number;
  avgDeliveryMinutes: number | null;
  cancellationsByReason: { reason: string; count: number }[];
}

/**
 * Daily summary. Freshness is judged by the value's own `generatedAt` (not by when a cache layer
 * stored it), so the shared Redis copy and the per-instance memory copy can never stack up:
 * whatever layer answers, the data is at most `summaryMaxAgeSec` old. One query per instance at a time.
 */
const memo = new Map<string, DailySummary>();
const inflight = new Map<string, Promise<DailySummary>>();
const isFresh = (v: DailySummary | null | undefined): v is DailySummary =>
  !!v && Date.now() - Date.parse(v.generatedAt) < config.summaryMaxAgeSec() * 1000;

export async function dailySummary(date: string): Promise<DailySummary> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("bad date");
  const local = memo.get(date);
  if (isFresh(local)) return local;
  const shared = await tryRedis("summary.get", (r) => r.get(`cache:summary:${date}`), null);
  if (shared) {
    try {
      const v = JSON.parse(shared) as DailySummary;
      if (isFresh(v)) {
        memo.set(date, v);
        return v;
      }
    } catch {
      /* recompute */
    }
  }
  let p = inflight.get(date);
  if (!p) {
    p = computeSummary(date).finally(() => inflight.delete(date));
    inflight.set(date, p);
  }
  const value = await p;
  memo.set(date, value);
  await tryRedis("summary.set", (r) => r.set(`cache:summary:${date}`, JSON.stringify(value), "EX", config.summaryMaxAgeSec()), null);
  return value;
}

async function computeSummary(date: string): Promise<DailySummary> {
  const generatedAt = new Date().toISOString(); // snapshot time = before the query reads the data
  const { start, end } = periodRange(date, date, config.timezone());
  const rows = await db.read<{ orders: number; delivered: number; cancelled: number; active: number; revenue: number; avg_min: number | null; reasons: { reason: string; count: number }[] | null }>(
    "reports.daily",
    `WITH d AS (
       SELECT * FROM orders o
       WHERE o.created_at >= $1 AND o.created_at < $2 AND ${REPORT_ORDERS_SQL}
     )
     SELECT count(*)::int AS orders,
            count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
            count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
            count(*) FILTER (WHERE status NOT IN ('delivered', 'cancelled'))::int AS active,
            COALESCE(sum(paid_amount - refunded_amount), 0)::int AS revenue,
            round(avg(extract(epoch FROM delivered_at - created_at) / 60.0) FILTER (WHERE status = 'delivered'), 1)::float AS avg_min,
            (SELECT json_agg(x) FROM (SELECT split_part(cancel_reason, ':', 1) AS reason, count(*)::int AS count FROM d WHERE status = 'cancelled' GROUP BY 1 ORDER BY 2 DESC) x) AS reasons
     FROM d`,
    [start, end],
  );
  const r = rows[0]!;
  return {
    date, generatedAt, orders: r.orders, delivered: r.delivered, cancelled: r.cancelled, active: r.active,
    revenue: r.revenue, avgDeliveryMinutes: r.avg_min, cancellationsByReason: r.reasons ?? [],
  };
}
