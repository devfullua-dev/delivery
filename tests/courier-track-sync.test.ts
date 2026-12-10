import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxItem } from "@/components/courier/idb";
import { db } from "@/lib/db";
import { assertSameCourier, normaliseTrack, recordLocations } from "@/lib/domain/courier";

// In-memory IndexedDB stand-in for the courier outbox.
const store = vi.hoisted(() => ({ items: [] as OutboxItem[], seq: 0, kv: new Map<string, unknown>() }));
vi.mock("@/components/courier/idb", () => ({
  outbox: {
    add: async (i: OutboxItem) => store.items.push({ ...i, seq: ++store.seq }),
    all: async () => store.items.map((i) => ({ ...i })),
    remove: async (seq: number) => void (store.items = store.items.filter((i) => i.seq !== seq)),
    removeMany: async (seqs: number[]) => void (store.items = store.items.filter((i) => !seqs.includes(i.seq!))),
    put: async (i: OutboxItem) => void (store.items = store.items.map((x) => (x.seq === i.seq ? i : x))),
  },
  kv: { get: async (k: string) => store.kv.get(k), set: async (k: string, v: unknown) => void store.kv.set(k, v), del: async (k: string) => void store.kv.delete(k) },
}));
const { flushOutbox } = await import("@/components/courier/sync");

const COURIER = 426;
const jsonRes = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const point = (min: number, courierId: number | undefined = COURIER): OutboxItem => ({ type: "track", courierId, lat: 50.45, lng: 30.52 + min / 1000, at: new Date(Date.now() - min * 60_000).toISOString() });

/** Regression #6: an expired session must never delete unsent track points / actions. */
describe("courier outbox with an expired session", () => {
  beforeEach(() => {
    store.items = [];
    store.seq = 0;
    store.kv.clear();
    vi.unstubAllGlobals();
  });

  it("401: keeps everything and never logs in again behind the courier's back", async () => {
    store.items.push({ ...point(3), seq: ++store.seq }, { ...point(2), seq: ++store.seq });
    store.items.push({ seq: ++store.seq, type: "action", courierId: COURIER, id: randomUUID(), orderId: "1", kind: "pickup", clientAt: new Date().toISOString(), attempts: 0 });
    const fetchMock = vi.fn(async (_url: string) => jsonRes(401, { error: { code: "UNAUTHORIZED" } }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await flushOutbox(COURIER);
    expect(r.authLost).toBe(true);
    expect(store.items).toHaveLength(3);
    // A courier id is not a credential: no silent POST /api/auth/login.
    expect(fetchMock.mock.calls.map((c) => c[0])).not.toContain("/api/auth/login");
  });

  it("after the courier logs in again, the queue is resent with recordedAt + sentAt, then cleared", async () => {
    store.items.push({ ...point(5), seq: ++store.seq }, { ...point(4), seq: ++store.seq });
    const bodies: { courierId: number; sentAt: string; points: { recordedAt: string }[] }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as (typeof bodies)[number]);
      return jsonRes(200, { accepted: 2 });
    }));
    const r = await flushOutbox(COURIER);
    expect(r).toMatchObject({ authLost: false, sent: 2 });
    expect(store.items).toHaveLength(0);
    expect(bodies[0]!.courierId).toBe(COURIER);
    expect(bodies[0]!.points.map((p) => p.recordedAt)).toHaveLength(2);
    expect(Date.parse(bodies[0]!.sentAt)).toBeGreaterThan(0);
  });

  it("actions carry the clock offset measured on a tiny request, not on the photo upload", async () => {
    store.items.push({ seq: ++store.seq, type: "action", courierId: COURIER, id: randomUUID(), orderId: "1", kind: "pickup", clientAt: new Date().toISOString(), attempts: 0 });
    const metas: { clockOffsetMs: number | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/courier/clock") return jsonRes(200, { now: Date.now() + 5 * 60_000 }); // phone is 5 min behind
      metas.push(JSON.parse(String((init?.body as FormData).get("meta"))) as (typeof metas)[number]);
      return jsonRes(200, { result: "applied" });
    }));
    await flushOutbox(COURIER);
    expect(metas).toHaveLength(1);
    expect(Math.abs(metas[0]!.clockOffsetMs! - 5 * 60_000)).toBeLessThan(1000);
    expect(store.items).toHaveLength(0);
  });

  it("keeps points on 5xx and never sends another courier's queued points", async () => {
    store.items.push({ ...point(1, 999), seq: ++store.seq }, { ...point(1), seq: ++store.seq });
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(503, {})));
    await flushOutbox(COURIER);
    expect(store.items).toHaveLength(2);
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
      sent.push(String(init?.body));
      return jsonRes(200, { accepted: 1 });
    }));
    await flushOutbox(COURIER);
    expect(store.items.map((i) => i.courierId)).toEqual([999]); // the other courier's point stays
    expect(sent).toHaveLength(1);
  });

  it("a cookie of another courier is refused (409), so the app keeps the data", () => {
    expect(() => assertSameCourier(426, 427)).toThrow(expect.objectContaining({ code: "COURIER_MISMATCH" }));
    expect(() => assertSameCourier(undefined, 427)).not.toThrow();
  });
});

describe("server accepts late track points", () => {
  it("corrects device clock skew from sentAt", () => {
    const now = Date.parse("2026-12-10T10:00:00Z");
    // Device clock is 5 minutes behind: it recorded at "09:50" device time = 09:55 real, sent at "09:55" device = 10:00 real.
    const { points, skewMs } = normaliseTrack([{ lat: 50.45, lng: 30.52, recordedAt: "2026-12-10T09:50:00Z" }, { lat: 1, lng: 1, at: "2026-12-10T09:51:00Z" }, { lat: Number.NaN, lng: 1, recordedAt: "x" }], "2026-12-10T09:55:00Z", now);
    expect(skewMs).toBe(5 * 60_000);
    expect(points.map((p) => p.at)).toEqual(["2026-12-10T09:55:00.000Z", "2026-12-10T09:56:00.000Z"]);
  });

  it("stores points recorded an hour ago while offline (no gaps), idempotently", async () => {
    const base = Date.now() - 3600_000;
    const pts = Array.from({ length: 12 }, (_, i) => ({ lat: 50.45, lng: 30.52 + i / 1000, recordedAt: new Date(base + i * 5000).toISOString() }));
    const sentAt = new Date().toISOString();
    expect((await recordLocations(COURIER, pts, { sentAt })).accepted).toBe(12);
    expect((await recordLocations(COURIER, pts, { sentAt })).accepted).toBe(0); // replay
    const [r] = await db.read<{ n: number }>("t", "SELECT count(*)::int AS n FROM courier_track WHERE courier_id = $1 AND recorded_at >= $2 AND recorded_at < $3", [COURIER, new Date(base).toISOString(), new Date(base + 60_000).toISOString()]);
    expect(r!.n).toBe(12);
  });
});

describe("courier screen = server state + queued actions", async () => {
  const { withPendingActions } = await import("@/components/courier/overlay");
  const base = { onShift: true, offer: null, position: null, activeOrder: { id: "5", status: "courier_to_restaurant" } } as unknown as Parameters<typeof withPendingActions>[0];

  it("a late server answer does not undo a queued pickup (deliver stays possible)", () => {
    expect(withPendingActions(base, [{ orderId: "5", kind: "pickup" }])?.activeOrder?.status).toBe("in_transit");
  });
  it("a queued deliver hides the order (and the customer's phone/address)", () => {
    expect(withPendingActions(base, [{ orderId: "5", kind: "pickup" }, { orderId: "5", kind: "deliver" }])?.activeOrder).toBeNull();
  });
  it("actions of other orders do not matter", () => {
    expect(withPendingActions(base, [{ orderId: "9", kind: "deliver" }])).toBe(base);
  });
});
