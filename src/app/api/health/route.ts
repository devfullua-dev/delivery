import { config } from "@/lib/config";
import { pool } from "@/lib/db";
import { json } from "@/lib/http";
import { redisReady } from "@/lib/redis";

export const dynamic = "force-dynamic";

/** Liveness + dependency status. Uses a raw ping (no artificial latency) — not business storage access. */
export async function GET(): Promise<Response> {
  let dbOk = false;
  try {
    await pool().query("SELECT 1");
    dbOk = true;
  } catch {
    dbOk = false;
  }
  return json({ ok: dbOk, instance: config.instanceId(), db: dbOk, redis: redisReady() }, { status: dbOk ? 200 : 503 });
}
