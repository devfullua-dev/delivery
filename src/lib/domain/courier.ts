import { config } from "../config";
import { db } from "../db";
import { badRequest, conflict } from "../errors";
import { log } from "../log";
import { publish, tryRedis } from "../redis";
import { announce, transition } from "./orders";
import { cancelReasonLabel, statusLabel, type OrderStatus } from "./status";

export interface CourierOffer {
  id: string;
  order_id: string;
  expires_at: string;
  distance_m: number;
  restaurant_name: string;
  restaurant_address: string;
  restaurant_lat: number;
  restaurant_lng: number;
  items_count: number;
  /** Rough delivery area only — the exact address is revealed after acceptance. */
  delivery_area: string;
}

export interface CourierActiveOrder {
  id: string;
  status: OrderStatus;
  restaurant_name: string;
  restaurant_address: string;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_address: string;
  delivery_lat: number;
  delivery_lng: number;
  customer_phone: string;
  items: { name: string; qty: number }[];
  total: number;
}

export interface CourierState {
  courierId: number;
  onShift: boolean;
  position: { lat: number; lng: number; at: string } | null;
  offer: CourierOffer | null;
  activeOrder: CourierActiveOrder | null;
  serverTime: string;
}

export async function getCourierState(courierId: number): Promise<CourierState> {
  const rows = await db.read<{
    on_shift: boolean; lat: number | null; lng: number | null; position_at: Date | null;
    offer: CourierOffer | null; active: CourierActiveOrder | null;
  }>(
    "courier.state",
    `SELECT cs.on_shift, cs.lat, cs.lng, cs.position_at,
       (SELECT json_build_object('id', co.id, 'order_id', co.order_id::text, 'expires_at', co.expires_at, 'distance_m', co.distance_m,
               'restaurant_name', r.name, 'restaurant_address', r.address, 'restaurant_lat', r.lat, 'restaurant_lng', r.lng,
               'items_count', (SELECT sum(qty) FROM order_items oi WHERE oi.order_id = o.id),
               'delivery_area', split_part(o.delivery_address, ',', 1))
          FROM courier_offers co JOIN orders o ON o.id = co.order_id JOIN restaurants r ON r.id = o.restaurant_id
          WHERE co.courier_id = cs.user_id AND co.state = 'pending' AND co.expires_at > now() LIMIT 1) AS offer,
       (SELECT json_build_object('id', o.id::text, 'status', o.status, 'restaurant_name', r.name, 'restaurant_address', r.address,
               'restaurant_lat', r.lat, 'restaurant_lng', r.lng, 'delivery_address', o.delivery_address,
               'delivery_lat', o.delivery_lat, 'delivery_lng', o.delivery_lng, 'customer_phone', o.customer_phone, 'total', o.total,
               'items', (SELECT json_agg(json_build_object('name', oi.name, 'qty', oi.qty)) FROM order_items oi WHERE oi.order_id = o.id))
          FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
          WHERE o.courier_id = cs.user_id AND o.status IN ('courier_to_restaurant', 'in_transit') LIMIT 1) AS active
     FROM courier_state cs WHERE cs.user_id = $1`,
    [courierId],
  );
  const r = rows[0];
  return {
    courierId,
    onShift: r?.on_shift ?? false,
    position: r && r.lat !== null && r.lng !== null && r.position_at ? { lat: r.lat, lng: r.lng, at: r.position_at.toISOString() } : null,
    offer: r?.offer ?? null,
    activeOrder: r?.active ?? null,
    serverTime: new Date().toISOString(),
  };
}

export async function setShift(courierId: number, onShift: boolean): Promise<void> {
  await db.write("courier_state.shift", "UPDATE courier_state SET on_shift = $2, last_seen_at = now() WHERE user_id = $1", [courierId, onShift]);
  if (!onShift) {
    await db.write("courier_offers.withdraw_shift_end", "UPDATE courier_offers SET state = 'declined', responded_at = now() WHERE courier_id = $1 AND state = 'pending'", [courierId]);
  }
  log.info("courier.shift", { courierId, onShift });
  await publish("ops", { type: "courier", courierId });
}

export interface TrackPoint {
  lat: number;
  lng: number;
  at: string; // when the point was recorded (ISO), after clock-skew correction
}

/** As sent by the app: `recordedAt` (current) or `at` (older app versions). */
export interface TrackPointInput {
  lat: number;
  lng: number;
  at?: string;
  recordedAt?: string;
}

/**
 * Queued data carries the courier id it was recorded under. If the cookie now belongs to another
 * courier (re-login on a shared phone), refuse instead of attributing the track/actions to the wrong person;
 * the app keeps the items until the right courier is logged in.
 */
export function assertSameCourier(claimed: unknown, viewerId: number): void {
  if (claimed === undefined || claimed === null) return;
  if (claimed !== viewerId) throw conflict("COURIER_MISMATCH", "Дані записані іншим кур'єром — увійдіть під своїм акаунтом, вони збережені на пристрої");
}

/** Max device clock correction applied from `sentAt` (larger values are treated as bogus). */
const MAX_SKEW_MS = 24 * 3600 * 1000;

/**
 * How far the device clock is behind (+) or ahead (−) of the server, from the moment the request was
 * sent by the device's clock (`sentAt`). Below 2 s it is network noise; above a day it is bogus. The
 * SAME correction must be applied to everything a device timestamps — track points AND actions —
 * otherwise the delivery time and the track disagree (holes or tails after trimming).
 */
export function deviceClockSkewMs(sentAt: string | null | undefined, serverNow = Date.now()): number {
  const sent = sentAt ? Date.parse(sentAt) : NaN;
  return Number.isNaN(sent) ? 0 : usableSkew(serverNow - sent);
}

/** Below 2 s it is network noise; above a day (or not a number) it is bogus. */
function usableSkew(skewMs: number): number {
  return !Number.isFinite(skewMs) || Math.abs(skewMs) < 2000 || Math.abs(skewMs) > MAX_SKEW_MS ? 0 : Math.round(skewMs);
}

/**
 * Normalises a batch: picks `recordedAt` (or legacy `at`), drops invalid points, and shifts all
 * timestamps by (server now − sentAt) when the device clock is off by more than 2 s, so points
 * recorded offline land at their real time in the operator's track.
 */
export function normaliseTrack(points: TrackPointInput[], sentAt: string | undefined, serverNow = Date.now()): { points: TrackPoint[]; skewMs: number } {
  const skewMs = deviceClockSkewMs(sentAt, serverNow);
  const out: TrackPoint[] = [];
  for (const p of points.slice(0, 2000)) {
    const raw = p.recordedAt ?? p.at;
    const t = typeof raw === "string" ? Date.parse(raw) : NaN;
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180 || Number.isNaN(t)) continue;
    out.push({ lat: p.lat, lng: p.lng, at: new Date(t + skewMs).toISOString() });
  }
  return { points: out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)), skewMs };
}

/**
 * Store a batch of GPS points (live or accumulated offline). Idempotent: PK (courier_id, recorded_at),
 * so a re-sent batch does not duplicate points. Latest position is pushed to Redis + pub/sub first
 * (≤1 s visibility on every instance), then persisted in PostgreSQL (source of truth for the track).
 */
export async function recordLocations(courierId: number, input: TrackPointInput[], opts: { sentAt?: string } = {}): Promise<{ accepted: number }> {
  const { points: valid, skewMs } = normaliseTrack(input, opts.sentAt);
  if (skewMs !== 0) log.info("courier.clock_skew", { courierId, skewMs });
  if (valid.length === 0) return { accepted: 0 };
  const points = input;
  if (valid.length !== points.length && points.length <= 2000) log.warn("courier.track_invalid_points", { courierId, dropped: points.length - valid.length });
  const last = valid[valid.length - 1]!;
  const isFresh = Date.now() - Date.parse(last.at) < 30_000;
  if (isFresh) {
    await tryRedis("courier.pos.set", (r) => r.set(`courier:pos:${courierId}`, JSON.stringify(last), "EX", 120), null);
    await publish("ops", { type: "pos", courierId, lat: last.lat, lng: last.lng, at: last.at });
  }
  const rows = await db.write<{ order_id: string | null; inserted: number }>(
    "courier_track.insert",
    `WITH act AS (
       SELECT id FROM orders WHERE courier_id = $1 AND status IN ('courier_to_restaurant', 'in_transit') LIMIT 1
     ), ins AS (
       -- Attribute each point by WHEN it was recorded: the order assigned to this courier at that moment
       -- (assignment .. delivery / cancellation). A batch recorded offline and sent before the "delivered"
       -- action reaches the server is trimmed again when that action lands (see applyCourierAction).
       INSERT INTO courier_track (courier_id, recorded_at, lat, lng, order_id)
       SELECT $1, x.at, x.lat, x.lng,
              (SELECT o.id FROM orders o
                WHERE o.courier_id = $1 AND o.courier_assigned_at IS NOT NULL AND o.courier_assigned_at <= x.at
                  AND x.at <= COALESCE(o.delivered_at, o.cancelled_at, 'infinity'::timestamptz)
                ORDER BY o.courier_assigned_at DESC LIMIT 1)
       FROM jsonb_to_recordset($2::jsonb) AS x(at timestamptz, lat float8, lng float8)
       ON CONFLICT DO NOTHING RETURNING 1
     ), st AS (
       UPDATE courier_state SET lat = $3, lng = $4, position_at = $5, last_seen_at = now()
       WHERE user_id = $1 AND (position_at IS NULL OR position_at <= $5)
     )
     SELECT (SELECT id FROM act)::text AS order_id, (SELECT count(*) FROM ins)::int AS inserted`,
    [courierId, JSON.stringify(valid), last.lat, last.lng, last.at],
  );
  const orderId = rows[0]?.order_id ?? null;
  if (orderId && isFresh) await publish(`order:${orderId}`, { type: "pos", courierId, lat: last.lat, lng: last.lng, at: last.at });
  if (valid.length > 1) log.info("courier.track_batch", { courierId, points: valid.length, inserted: rows[0]?.inserted ?? 0, orderId: orderId ?? undefined });
  return { accepted: rows[0]?.inserted ?? 0 };
}

export type ActionKind = "pickup" | "deliver";
export interface CourierActionInput {
  id: string; // client-generated UUID — idempotency key
  orderId: string;
  kind: ActionKind;
  clientAt: Date;
  /**
   * Server time − device time, measured by the app on a tiny request (`GET /api/courier/clock`).
   * Preferred over `sentAt`: an action carries a photo, and its upload time would look like skew.
   */
  clockOffsetMs?: number | null;
  /** Fallback: device time when the request was sent (fine for small requests, e.g. the simulator). */
  sentAt?: string | null;
  photo?: string | null;
}
export interface CourierActionResult {
  id: string;
  result: "applied" | "conflict";
  message: string | null;
  orderStatus: OrderStatus | null;
  replay: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * May a delivery photo for this action be written to disk? Checked BEFORE anything is stored, so a
 * courier can neither fill the shared volume with photos for other couriers' orders nor overwrite
 * another courier's photo (files are named by the action id):
 *  - re-sent action: the id must already belong to this courier and this order (else 409), and the
 *    action must already reference its photo (a replay never updates the row, so no orphan files);
 *  - new action: the order must be assigned to this courier right now. If it is not (reassigned or
 *    taken away while offline) the photo is simply not stored — the action still goes through
 *    `applyCourierAction`, which records the conflict and explains it to the courier.
 */
export async function mayStoreActionPhoto(courierId: number, actionId: string, orderId: string): Promise<boolean> {
  if (!UUID_RE.test(actionId)) throw badRequest("Некоректний id дії");
  const [r] = await db.read<{ action_courier: number | null; action_order: string | null; action_photo: string | null; order_courier: number | null }>(
    "courier.photoOwner",
    `SELECT a.courier_id AS action_courier, a.order_id::text AS action_order, a.photo AS action_photo,
            (SELECT courier_id FROM orders WHERE id = $2) AS order_courier
     FROM (SELECT 1) one LEFT JOIN courier_actions a ON a.id = $1`,
    [actionId, orderId],
  );
  if (r?.action_courier != null) {
    if (r.action_courier !== courierId || r.action_order !== orderId) throw conflict("ACTION_ID_TAKEN", "Цей id дії вже використано для іншої дії");
    // A re-send changes nothing in the stored action, so only rewrite a file the action already
    // references (e.g. the first upload was cut off); a conflicted / photo-less action gets no file.
    return r.action_photo !== null;
  }
  return r?.order_courier === courierId;
}

/**
 * Apply an (possibly offline, possibly re-sent) courier action exactly once.
 * 1. Insert the action row by its client UUID (ON CONFLICT DO NOTHING) — a duplicate returns the stored result.
 * 2. CAS the order status (guarded by courier_id). The server is the authority: if the order was
 *    cancelled meanwhile, the action is recorded as a conflict and NEVER turns a cancelled order into
 *    a delivered one; the courier gets an explanation.
 */
export async function applyCourierAction(courierId: number, a: CourierActionInput): Promise<CourierActionResult> {
  if (!UUID_RE.test(a.id)) throw badRequest("Некоректний id дії");
  if (Number.isNaN(a.clientAt.getTime())) throw badRequest("Некоректний час дії");
  const target: OrderStatus = a.kind === "pickup" ? "in_transit" : "delivered";
  // The device clock may be off: shift the action time exactly like the track points of that device
  // (same `sentAt` rule), so "delivered at" and the track line up; never accept a time in the future.
  const now = Date.now();
  const skewMs = typeof a.clockOffsetMs === "number" ? usableSkew(a.clockOffsetMs) : deviceClockSkewMs(a.sentAt, now);
  if (skewMs !== 0) log.info("courier.clock_skew", { courierId, skewMs, actionId: a.id });
  const corrected = a.clientAt.getTime() + skewMs;
  const clientAt = new Date(Math.min(corrected, now));

  const out = await db.tx("courier.action", async (q) => {
    const ins = await q.write<{ id: string }>(
      "courier_actions.claim",
      `INSERT INTO courier_actions (id, courier_id, order_id, kind, client_at, result, photo, instance)
       VALUES ($1, $2, $3, $4, $5, 'applied', $6, $7) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [a.id, courierId, a.orderId, a.kind, clientAt, a.photo ?? null, config.instanceId()],
    );
    if (!ins[0]) return { replay: true as const };
    const upd = await transition(q, {
      orderId: a.orderId,
      to: target,
      actor: { role: "courier", id: courierId },
      guardCourierId: courierId,
      clientAt,
      reason: a.kind === "pickup" ? "courier picked up" : "courier delivered",
      details: { actionId: a.id, photo: a.photo ?? undefined, offline: Date.now() - clientAt.getTime() > 15_000 },
    });
    if (upd) {
      if (a.kind === "deliver") {
        // Points recorded after the real (device) delivery time are not part of this delivery's track.
        await q.write("courier_track.trimAfterDelivery", "UPDATE courier_track SET order_id = NULL WHERE order_id = $1 AND recorded_at > $2", [a.orderId, clientAt]);
      }
      return { replay: false as const, applied: upd };
    }
    const cur = await q.read<{ status: OrderStatus; cancel_reason: string | null; courier_id: number | null }>(
      "orders.statusForConflict",
      "SELECT status, cancel_reason, courier_id FROM orders WHERE id = $1",
      [a.orderId],
    );
    const c = cur[0];
    if (c && c.courier_id === courierId && (c.status === target || (a.kind === "pickup" && c.status === "delivered"))) {
      return { replay: false as const, already: c.status };
    }
    const verb = a.kind === "pickup" ? "забрав" : "доставив";
    let message: string;
    if (!c || c.courier_id !== courierId) message = "Замовлення більше не закріплене за вами.";
    else if (c.status === "cancelled") message = `Замовлення №${a.orderId} скасовано (${cancelReasonLabel(c.cancel_reason)}), поки ви були без зв'язку. Позначка «${verb}» не застосована. Зверніться в підтримку щодо повернення страви.`;
    else message = `Дія «${verb}» неможлива у статусі «${statusLabel(c.status)}».`;
    await q.write("courier_actions.conflict", "UPDATE courier_actions SET result = 'conflict', message = $2 WHERE id = $1", [a.id, message]);
    await q.write(
      "order_events.conflict",
      `INSERT INTO order_events (order_id, kind, actor_role, actor_id, reason, instance, client_at, details)
       VALUES ($1, 'conflict', 'courier', $2, $3, $4, $5, $6::jsonb)`,
      [a.orderId, courierId, message, config.instanceId(), clientAt, JSON.stringify({ actionId: a.id, kind: a.kind, currentStatus: c?.status ?? null })],
    );
    return { replay: false as const, conflict: message, status: c?.status ?? null };
  });

  if (out.replay) {
    const rows = await db.read<{ result: "applied" | "conflict"; message: string | null; status: OrderStatus }>(
      "courier_actions.replay",
      "SELECT ca.result, ca.message, o.status FROM courier_actions ca JOIN orders o ON o.id = ca.order_id WHERE ca.id = $1 AND ca.courier_id = $2",
      [a.id, courierId],
    );
    const r = rows[0];
    log.info("courier.action", { actionId: a.id, orderId: a.orderId, kind: a.kind, result: r?.result ?? "unknown", replay: true });
    return { id: a.id, result: r?.result ?? "conflict", message: r?.message ?? null, orderStatus: r?.status ?? null, replay: true };
  }
  if ("applied" in out && out.applied) {
    log.info("courier.action", { actionId: a.id, orderId: a.orderId, kind: a.kind, result: "applied", clientAt: clientAt.toISOString(), lagMs: Date.now() - clientAt.getTime() });
    await announce(out.applied);
    return { id: a.id, result: "applied", message: null, orderStatus: out.applied.status, replay: false };
  }
  if ("already" in out) {
    log.info("courier.action", { actionId: a.id, orderId: a.orderId, kind: a.kind, result: "applied", note: "already in target state" });
    return { id: a.id, result: "applied", message: null, orderStatus: out.already ?? null, replay: false };
  }
  log.warn("courier.action", { actionId: a.id, orderId: a.orderId, kind: a.kind, result: "conflict", status: out.status });
  await publish("ops", { type: "conflict", orderId: a.orderId });
  return { id: a.id, result: "conflict", message: out.conflict ?? null, orderStatus: out.status ?? null, replay: false };
}

/** Latest positions of all couriers on shift; Redis first (fresh), PostgreSQL as fallback. */
export async function liveCouriers(): Promise<{ courierId: number; name: string; lat: number; lng: number; at: string; orderId: string | null; status: OrderStatus | null }[]> {
  const rows = await db.read<{ user_id: number; name: string; lat: number; lng: number; position_at: Date; order_id: string | null; status: OrderStatus | null }>(
    "courier.live",
    `SELECT cs.user_id, u.name, cs.lat, cs.lng, cs.position_at, o.id::text AS order_id, o.status
     FROM courier_state cs JOIN users u ON u.id = cs.user_id
     LEFT JOIN orders o ON o.courier_id = cs.user_id AND o.status IN ('courier_to_restaurant', 'in_transit')
     WHERE cs.on_shift AND cs.lat IS NOT NULL`,
  );
  const keys = rows.map((r) => `courier:pos:${r.user_id}`);
  const fresh = keys.length ? await tryRedis("courier.pos.mget", (r) => r.mget(...keys), [] as (string | null)[]) : [];
  return rows.map((r, i) => {
    const f = fresh[i] ? (JSON.parse(fresh[i]!) as TrackPoint) : null;
    const useRedis = f && Date.parse(f.at) > r.position_at.getTime();
    return {
      courierId: r.user_id,
      name: r.name,
      lat: useRedis ? f.lat : r.lat,
      lng: useRedis ? f.lng : r.lng,
      at: useRedis ? f.at : r.position_at.toISOString(),
      orderId: r.order_id,
      status: r.status,
    };
  });
}
