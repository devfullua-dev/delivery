/**
 * Courier simulator: drives N couriers (default 20, user ids 401..420) through the SAME HTTP endpoints
 * as the /courier web app (login, shift, state, offers, locations, actions with photo).
 * Couriers drive around, accept / decline / ignore offers, pick up and deliver, and sometimes "lose
 * connectivity" for 10–60 s — during which GPS points and actions are queued locally and flushed in
 * order afterwards (exactly like the offline web app).
 *
 * Env: BASE_URL (http://localhost:3000), SIMULATOR_ENABLED (true), SIM_COURIERS (20), SIM_SPEED_MPS (120),
 *      SIM_FIRST_ID (401), SIM_OFFLINE_CHANCE (per-second probability, 0.004).
 */
import { randomUUID } from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const N = Number(process.env.SIM_COURIERS ?? 20);
const FIRST = Number(process.env.SIM_FIRST_ID ?? 401);
const SPEED = Number(process.env.SIM_SPEED_MPS ?? 120);
const OFFLINE_CHANCE = Number(process.env.SIM_OFFLINE_CHANCE ?? 0.004);
const GPS_MS = 5000;
const CITY = { minLat: 50.4, maxLat: 50.5, minLng: 30.42, maxLng: 30.63 };
// Minimal JPEG header bytes — the server only checks the MIME type and size.
const PHOTO = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");

const log = (evt: string, f: Record<string, unknown> = {}) => console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "simulator", evt, ...f }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);

interface LatLng { lat: number; lng: number }
function dist(a: LatLng, b: LatLng): number {
  const x = (b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(x, b.lat - a.lat) * 111_320;
}
function step(from: LatLng, to: LatLng, m: number): LatLng {
  const d = dist(from, to);
  if (d <= m) return { ...to };
  const f = m / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

interface State {
  onShift: boolean;
  position: { lat: number; lng: number } | null;
  offer: { id: string; order_id: string; expires_at: string; restaurant_lat: number; restaurant_lng: number } | null;
  activeOrder: { id: string; status: string; restaurant_lat: number; restaurant_lng: number; delivery_lat: number; delivery_lng: number } | null;
}
type Action = { id: string; orderId: string; kind: "pickup" | "deliver"; clientAt: string };

class SimCourier {
  cookie = "";
  pos: LatLng = { lat: rand(CITY.minLat, CITY.maxLat), lng: rand(CITY.minLng, CITY.maxLng) };
  wander: LatLng = { lat: rand(CITY.minLat, CITY.maxLat), lng: rand(CITY.minLng, CITY.maxLng) };
  offlineUntil = 0;
  points: { lat: number; lng: number; at: string }[] = [];
  actions: Action[] = [];
  state: State | null = null;
  decided = new Set<string>();
  /** Local view of the active order progress (applied optimistically while offline). */
  local: { orderId: string; phase: "to_restaurant" | "to_customer" | "done" } | null = null;
  lastGps = 0;
  lastPoll = 0;

  constructor(readonly id: number) {}

  get online() {
    return Date.now() >= this.offlineUntil;
  }

  async http(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.online) throw new Error("offline");
    return fetch(BASE + path, { ...init, headers: { ...(init.headers ?? {}), cookie: this.cookie }, signal: AbortSignal.timeout(20_000) });
  }

  async json<T>(path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
    const res = await this.http(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, data: text ? (JSON.parse(text) as T) : null };
  }

  async login() {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: this.id }) });
    const set = res.headers.get("set-cookie");
    if (!res.ok || !set) throw new Error(`login failed ${res.status}`);
    this.cookie = set.split(";")[0]!;
    const st = await this.json<State>("/api/courier/shift", { onShift: true });
    this.state = st.data;
    if (st.data?.position) this.pos = { lat: st.data.position.lat, lng: st.data.position.lng };
    log("courier.online", { courierId: this.id });
  }

  async flush() {
    if (!this.online) return;
    if (this.points.length) {
      const batch = this.points.slice(0, 500);
      const r = await this.json("/api/courier/locations", { points: batch });
      if (r.status < 500) this.points.splice(0, batch.length);
    }
    while (this.actions.length && this.online) {
      const a = this.actions[0]!;
      const form = new FormData();
      form.set("meta", JSON.stringify({ ...a, sentAt: new Date().toISOString() }));
      if (a.kind === "deliver") form.set("photo", new Blob([PHOTO], { type: "image/jpeg" }), "door.jpg");
      const res = await this.http("/api/courier/actions", { method: "POST", body: form });
      if (res.status >= 500) return;
      const body = (await res.json().catch(() => null)) as { result?: string; message?: string } | null;
      this.actions.shift();
      log("courier.action_sent", { courierId: this.id, orderId: a.orderId, kind: a.kind, result: body?.result ?? res.status, message: body?.message ?? undefined, lagMs: Date.now() - Date.parse(a.clientAt) });
      if (body?.result === "conflict") this.local = null;
    }
  }

  async tick() {
    const now = Date.now();
    if (this.online && Math.random() < OFFLINE_CHANCE) {
      const sec = Math.round(rand(10, 60));
      this.offlineUntil = now + sec * 1000;
      log("courier.connection_lost", { courierId: this.id, seconds: sec });
    }
    const wasOffline = this.offlineUntil > 0 && this.online && this.offlineUntil > now - 1000;

    // 1. Move.
    const target = this.target();
    this.pos = step(this.pos, target, SPEED);
    if (dist(this.pos, this.wander) < 50) this.wander = { lat: rand(CITY.minLat, CITY.maxLat), lng: rand(CITY.minLng, CITY.maxLng) };

    // 2. Arrivals => queued actions (work offline too).
    if (this.local && this.local.phase === "to_restaurant" && this.state?.activeOrder && dist(this.pos, { lat: this.state.activeOrder.restaurant_lat, lng: this.state.activeOrder.restaurant_lng }) < 30) {
      this.actions.push({ id: randomUUID(), orderId: this.local.orderId, kind: "pickup", clientAt: new Date().toISOString() });
      this.local.phase = "to_customer";
    } else if (this.local && this.local.phase === "to_customer" && this.state?.activeOrder && dist(this.pos, { lat: this.state.activeOrder.delivery_lat, lng: this.state.activeOrder.delivery_lng }) < 30) {
      this.actions.push({ id: randomUUID(), orderId: this.local.orderId, kind: "deliver", clientAt: new Date().toISOString() });
      this.local.phase = "done";
    }

    // 3. GPS every 5 s (queued; flushed when online).
    if (now - this.lastGps >= GPS_MS) {
      this.lastGps = now;
      this.points.push({ lat: +this.pos.lat.toFixed(6), lng: +this.pos.lng.toFixed(6), at: new Date().toISOString() });
    }
    if (!this.online) return;
    if (wasOffline) log("courier.connection_restored", { courierId: this.id, queuedPoints: this.points.length, queuedActions: this.actions.length });
    await this.flush();

    // 4. Poll state.
    if (now - this.lastPoll >= 2000 || this.actions.length === 0 && this.local?.phase === "done") {
      this.lastPoll = now;
      const r = await this.json<State>("/api/courier/state");
      if (r.status === 401) return this.login();
      if (r.data) this.state = r.data;
      const s = this.state;
      if (!s) return;
      if (!s.onShift) await this.json("/api/courier/shift", { onShift: true });
      if (s.activeOrder) {
        if (!this.local || this.local.orderId !== s.activeOrder.id) {
          this.local = { orderId: s.activeOrder.id, phase: s.activeOrder.status === "in_transit" ? "to_customer" : "to_restaurant" };
        }
      } else if (this.actions.length === 0) this.local = null;
      if (s.offer && !s.activeOrder && !this.decided.has(s.offer.id)) {
        this.decided.add(s.offer.id);
        void this.decide(s.offer.id, s.offer.order_id);
      }
    }
  }

  async decide(offerId: string, orderId: string) {
    await sleep(rand(1000, 6000));
    const roll = Math.random();
    try {
      if (roll < 0.85) {
        const r = await this.json<{ orderId?: string; error?: { message: string } }>(`/api/courier/offers/${offerId}`, { action: "accept" });
        log("courier.offer_decision", { courierId: this.id, orderId, decision: "accept", status: r.status });
        this.lastPoll = 0;
      } else if (roll < 0.95) {
        await this.json(`/api/courier/offers/${offerId}`, { action: "decline" });
        log("courier.offer_decision", { courierId: this.id, orderId, decision: "decline" });
      } else log("courier.offer_decision", { courierId: this.id, orderId, decision: "ignore" });
    } catch {
      log("courier.offer_decision", { courierId: this.id, orderId, decision: "lost_connection" });
    }
  }

  target(): LatLng {
    const s = this.state;
    if (this.local && s?.activeOrder && this.local.orderId === s.activeOrder.id) {
      if (this.local.phase === "to_restaurant") return { lat: s.activeOrder.restaurant_lat, lng: s.activeOrder.restaurant_lng };
      if (this.local.phase === "to_customer") return { lat: s.activeOrder.delivery_lat, lng: s.activeOrder.delivery_lng };
      return this.pos;
    }
    if (s?.offer) return { lat: s.offer.restaurant_lat, lng: s.offer.restaurant_lng };
    return this.wander;
  }

  async run() {
    for (;;) {
      try {
        await this.login();
        break;
      } catch (e) {
        log("courier.login_retry", { courierId: this.id, error: (e as Error).message });
        await sleep(3000);
      }
    }
    for (;;) {
      const t = Date.now();
      try {
        await this.tick();
      } catch (e) {
        if ((e as Error).message !== "offline") log("courier.error", { courierId: this.id, error: (e as Error).message });
      }
      await sleep(Math.max(50, 1000 - (Date.now() - t)));
    }
  }
}

async function waitForApp() {
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return;
    } catch {
      /* retry */
    }
    log("simulator.waiting_for_app", { base: BASE });
    await sleep(2000);
  }
}

async function main() {
  if ((process.env.SIMULATOR_ENABLED ?? "true") === "false") {
    log("simulator.disabled", { hint: "set SIMULATOR_ENABLED=true to run" });
    return;
  }
  await waitForApp();
  log("simulator.started", { couriers: N, first: FIRST, speedMps: SPEED, base: BASE });
  const couriers = Array.from({ length: N }, (_, i) => new SimCourier(FIRST + i));
  await Promise.all(couriers.map(async (c, i) => {
    await sleep(i * 150);
    await c.run();
  }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
