"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CourierState } from "@/lib/domain/courier";
import { withPendingActions } from "./overlay";
import { STATUS_LABEL } from "@/lib/domain/status";
import { uuid } from "@/lib/client";
import { distanceM } from "@/lib/geo";
import { formatUAH } from "@/lib/money";
import { fmtTime } from "@/lib/ui";
import { CityMap, type MapMarker } from "../CityMap";
import { useLive } from "../useLive";
import { kv, outbox, type OutboxItem } from "./idb";
import { compressPhoto, flushOutbox, type Notice } from "./sync";

const GPS_EVERY_MS = 5000;
const DEMO_STEP_M = 120;

type Pending = Extract<OutboxItem, { type: "action" }>;

export function CourierApp({ courierId, name }: { courierId: number; name: string }) {
  const [state, setState] = useState<CourierState | null>(null);
  const [online, setOnline] = useState(true);
  const [pending, setPending] = useState<Pending[]>([]);
  const [trackQueued, setTrackQueued] = useState(0);
  const [notices, setNotices] = useState<Notice[]>([]);
  // Real phone GPS by default; the demo simulation is only for testing and must be switched on by hand.
  const [demoGps, setDemoGps] = useState(false);
  const [gps, setGps] = useState<"waiting" | "ok" | "denied" | "unavailable">("waiting");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [authLost, setAuthLost] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const pos = useRef<{ lat: number; lng: number } | null>(null);
  const realPos = useRef<{ lat: number; lng: number } | null>(null);
  const [me, setMe] = useState<{ lat: number; lng: number } | null>(null);
  const stateRef = useRef<CourierState | null>(null);
  const router = useRouter();
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const refreshQueue = useCallback(async () => {
    const all = await outbox.all();
    setPending(all.filter((i): i is Pending => i.type === "action"));
    setTrackQueued(all.filter((i) => i.type === "track").length);
    setNotices((await kv.get<Notice[]>("notices")) ?? []);
  }, []);

  const loadState = useCallback(async () => {
    try {
      const res = await fetch("/api/courier/state", { cache: "no-store" });
      // Expired session: stay on this screen (the queue keeps recording into IndexedDB) and ask the
      // courier to log in again; nothing is re-authenticated silently.
      if (res.status === 401 || res.status === 403) {
        setAuthLost(true);
        return;
      }
      setAuthLost(false);
      if (!res.ok) throw new Error(String(res.status));
      const s = (await res.json()) as CourierState;
      setState(s);
      setOnline(true);
      await kv.set(`state:${courierId}`, s);
      if (!pos.current && s.position) {
        pos.current = { lat: s.position.lat, lng: s.position.lng };
        setMe(pos.current);
      }
    } catch {
      setOnline(false);
    }
  }, [courierId]);

  const sync = useCallback(async () => {
    const r = await flushOutbox(courierId);
    // An empty queue sends nothing, so also trust the browser's own connectivity flag.
    setOnline(r.online && navigator.onLine);
    setAuthLost(r.authLost);
    await refreshQueue();
    if (r.sent > 0) await loadState();
  }, [courierId, loadState, refreshQueue]);

  // Boot: cached state first (works offline), then network; register the Service Worker.
  useEffect(() => {
    // Read synchronously, before any await: a click on the checkbox during boot must not be
    // overwritten by a late read of the old value.
    setDemoGps(readDemoGps());
    void (async () => {
      const cached = await kv.get<CourierState>(`state:${courierId}`);
      if (cached) {
        setState((s) => s ?? cached);
        if (cached.position) {
          pos.current = { lat: cached.position.lat, lng: cached.position.lng };
          setMe(pos.current);
        }
      }
      await refreshQueue();
      await loadState();
      await sync();
    })();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    const on = () => void sync();
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    const t = setInterval(() => void sync(), 5000);
    const c = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
      clearInterval(t);
      clearInterval(c);
    };
  }, [courierId, loadState, refreshQueue, sync]);

  useLive([`courier:${courierId}`], () => void loadState(), { onPoll: () => void loadState(), pollMs: 3000, safetyMs: 10000 });

  // Real GPS of the phone (default). Errors are shown; nothing is invented when there is no fix.
  useEffect(() => {
    if (demoGps) return;
    if (!("geolocation" in navigator)) {
      queueMicrotask(() => setGps("unavailable"));
      return;
    }
    const id = navigator.geolocation.watchPosition(
      (p) => {
        realPos.current = { lat: p.coords.latitude, lng: p.coords.longitude };
        setGps("ok");
      },
      (e) => setGps(e.code === e.PERMISSION_DENIED ? "denied" : "unavailable"),
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [demoGps]);

  // Every 5 s: record a GPS point into the outbox (online or not), then try to flush.
  useEffect(() => {
    const t = setInterval(async () => {
      const s = stateRef.current;
      if (!s?.onShift) return;
      let p = demoGps ? pos.current : realPos.current;
      if (demoGps) {
        const cur = pos.current ?? { lat: 50.45, lng: 30.52 };
        const target = s.activeOrder
          ? s.activeOrder.status === "courier_to_restaurant"
            ? { lat: s.activeOrder.restaurant_lat, lng: s.activeOrder.restaurant_lng }
            : { lat: s.activeOrder.delivery_lat, lng: s.activeOrder.delivery_lng }
          : s.offer
            ? { lat: s.offer.restaurant_lat, lng: s.offer.restaurant_lng }
            : null;
        if (target) {
          const d = distanceM(cur, target);
          const f = d <= DEMO_STEP_M ? 1 : DEMO_STEP_M / d;
          p = { lat: cur.lat + (target.lat - cur.lat) * f, lng: cur.lng + (target.lng - cur.lng) * f };
        } else p = { lat: cur.lat + (Math.random() - 0.5) * 0.0006, lng: cur.lng + (Math.random() - 0.5) * 0.0009 };
        pos.current = p;
      }
      if (!p) return;
      setMe(p);
      await outbox.add({ type: "track", courierId, lat: +p.lat.toFixed(6), lng: +p.lng.toFixed(6), at: new Date().toISOString() });
      await sync();
    }, GPS_EVERY_MS);
    return () => clearInterval(t);
  }, [courierId, demoGps, sync]);

  const post = async (url: string, body: unknown) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
      if (!res.ok) setMsg(data?.error?.message ?? `Помилка ${res.status}`);
      await loadState();
    } catch {
      setMsg("Немає зв'язку. Ця дія потребує мережі.");
      setOnline(false);
    } finally {
      setBusy(false);
    }
  };

  const queueAction = async (kind: "pickup" | "deliver", photo?: File) => {
    const s = stateRef.current;
    if (!s?.activeOrder) return;
    setBusy(true);
    const blob = photo ? await compressPhoto(photo) : null;
    await outbox.add({ type: "action", courierId, id: uuid(), orderId: s.activeOrder.id, kind, clientAt: new Date().toISOString(), photo: blob, attempts: 0 });
    // Optimistic local state; after "delivered" the customer's phone/address are dropped from the cache.
    const next: CourierState =
      kind === "pickup"
        ? { ...s, activeOrder: { ...s.activeOrder, status: "in_transit" } }
        : { ...s, activeOrder: null };
    setState(next);
    await kv.set(`state:${courierId}`, next);
    setBusy(false);
    await refreshQueue();
    void sync();
  };

  const dismiss = async (id: string) => {
    const left = notices.filter((n) => n.id !== id);
    setNotices(left);
    await kv.set("notices", left);
  };

  const s = withPendingActions(state, pending);
  const pendingFor = (orderId: string) => pending.filter((p) => p.orderId === orderId);
  const offerLeft = s?.offer ? Math.max(0, Math.round((Date.parse(s.offer.expires_at) - now) / 1000)) : 0;
  const markers: MapMarker[] = [];
  if (me) markers.push({ ...me, color: "#2563a8", label: "Я", size: 8 });
  if (s?.activeOrder) {
    markers.push({ lat: s.activeOrder.restaurant_lat, lng: s.activeOrder.restaurant_lng, color: "#e4572e", shape: "square", label: s.activeOrder.restaurant_name, size: 6 });
    markers.push({ lat: s.activeOrder.delivery_lat, lng: s.activeOrder.delivery_lng, color: "#1f1d1a", shape: "pin", label: "Клієнт", size: 8 });
  } else if (s?.offer) markers.push({ lat: s.offer.restaurant_lat, lng: s.offer.restaurant_lng, color: "#e4572e", shape: "square", label: s.offer.restaurant_name, size: 6 });

  return (
    <div className="courier-app stack">
      <div className="row between">
        <div>
          <div className="bold">{name}</div>
          <div className="row small">
            {online ? (
              <span className="badge badge-ok" data-testid="net-status">
                <span className="dot dot-ok" /> онлайн
              </span>
            ) : (
              <span className="badge badge-warn" data-testid="net-status">
                <span className="dot dot-warn pulse" /> офлайн
              </span>
            )}
            {s ? <span className={`badge ${s.onShift ? "badge-info" : ""}`}>{s.onShift ? "на зміні" : "не на зміні"}</span> : null}
          </div>
        </div>
        {s ? (
          <button className={`btn ${s.onShift ? "" : "btn-primary"}`} disabled={busy || !online} onClick={() => post("/api/courier/shift", { onShift: !s.onShift })} data-testid="shift-toggle">
            {s.onShift ? "Завершити зміну" : "Почати зміну"}
          </button>
        ) : null}
      </div>

      {!online ? <div className="alert alert-warn small">Немає зв&apos;язку. Дії «забрав / доставив» і координати зберігаються на телефоні та відправляться автоматично.</div> : null}
      {authLost ? (
        <div className="alert alert-danger small" data-testid="auth-lost">
          Сесія закінчилась або на телефоні увійшов інший користувач. {trackQueued} точок треку і {pending.length} дій збережено на пристрої —
          вони відправляться, щойно ви знову увійдете як {name}.{" "}
          <button className="btn btn-sm" onClick={() => router.push("/login?next=%2Fcourier&role=courier")}>Увійти знову</button>
        </div>
      ) : null}
      {msg ? <div className="alert alert-danger small">{msg}</div> : null}
      {notices.map((n) => (
        <div key={n.id} className={`alert ${n.kind === "conflict" ? "alert-danger" : "alert-warn"} small`} data-testid="conflict-notice">
          <div className="row between">
            <b>{n.kind === "conflict" ? "Конфлікт" : "Помилка"}</b>
            <button className="btn btn-sm" onClick={() => dismiss(n.id)}>Зрозуміло</button>
          </div>
          {n.text}
        </div>
      ))}

      {pending.length > 0 || trackQueued > 0 ? (
        <div className="stack" style={{ gap: 6 }} data-testid="pending-queue">
          {pending.map((p) => (
            <div key={p.id} className="queue-item">
              <span>
                {p.kind === "pickup" ? "Забрав" : "Доставив"} · №{p.orderId} · {fmtTime(p.clientAt)}
              </span>
              <span className="bold">збережено, очікує відправки</span>
            </div>
          ))}
          {trackQueued > 0 ? <div className="tiny muted">GPS-точок у черзі: {trackQueued}</div> : null}
        </div>
      ) : null}

      {s?.offer && !s.activeOrder ? (
        <div className="card stack" style={{ borderColor: "var(--accent)" }} data-testid="offer">
          <div className="row between">
            <b>Нова пропозиція №{s.offer.order_id}</b>
            <span className={`badge ${offerLeft < 10 ? "badge-danger" : "badge-warn"}`}>{offerLeft} с</span>
          </div>
          <div className="small">
            <div>Ресторан: <b>{s.offer.restaurant_name}</b>, {s.offer.restaurant_address}</div>
            <div>До ресторану: {(s.offer.distance_m / 1000).toFixed(1)} км · позицій: {s.offer.items_count}</div>
            <div>Район доставки: {s.offer.delivery_area}</div>
          </div>
          <div className="row">
            <button className="btn btn-ok btn-lg" style={{ flex: 1 }} disabled={busy || !online || offerLeft === 0} onClick={() => post(`/api/courier/offers/${s.offer!.id}`, { action: "accept" })} data-testid="offer-accept">
              Прийняти
            </button>
            <button className="btn btn-lg" disabled={busy || !online} onClick={() => post(`/api/courier/offers/${s.offer!.id}`, { action: "decline" })}>
              Відмовитись
            </button>
          </div>
        </div>
      ) : null}

      {s?.activeOrder ? (
        <div className="card stack" data-testid="active-order">
          <div className="row between">
            <b>Замовлення №{s.activeOrder.id}</b>
            <span className="badge badge-info">{STATUS_LABEL[s.activeOrder.status]}</span>
          </div>
          <div className="small stack" style={{ gap: 4 }}>
            <div>🍽 {s.activeOrder.restaurant_name}, {s.activeOrder.restaurant_address}</div>
            <div>🏠 {s.activeOrder.delivery_address}</div>
            <div>📞 <a href={`tel:${s.activeOrder.customer_phone}`}>{s.activeOrder.customer_phone}</a></div>
            <div className="muted">{(s.activeOrder.items ?? []).map((i) => `${i.qty}×${i.name}`).join(", ")} · {formatUAH(s.activeOrder.total)}</div>
          </div>
          {s.activeOrder.status === "courier_to_restaurant" ? (
            <button className="btn btn-primary btn-lg" disabled={busy || pendingFor(s.activeOrder.id).some((p) => p.kind === "pickup")} onClick={() => queueAction("pickup")} data-testid="pickup">
              Забрав замовлення
            </button>
          ) : (
            <label className="btn btn-ok btn-lg" style={{ flexDirection: "row" }} data-testid="deliver-label">
              📷 Доставив (фото біля дверей)
              <input
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                data-testid="deliver-photo"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void queueAction("deliver", f);
                  e.target.value = "";
                }}
              />
            </label>
          )}
        </div>
      ) : s?.onShift && !s.offer ? (
        <div className="card muted small">Очікуємо пропозиції… Пропозиція діє 30 секунд.</div>
      ) : null}

      {!demoGps && gps !== "ok" ? (
        <div className={`alert small ${gps === "waiting" ? "alert-warn" : "alert-danger"}`} data-testid="gps-status" data-gps={gps}>
          {gps === "waiting"
            ? "Визначаємо місцезнаходження за GPS телефона…"
            : gps === "denied"
              ? "Доступ до геолокації заборонено. Дозвольте його для цього сайту в налаштуваннях браузера — без координат ви не отримуватимете замовлення поблизу."
              : "GPS недоступний (немає сигналу або браузер не підтримує геолокацію). Координати не надсилаються, поки GPS не з'явиться."}
        </div>
      ) : null}
      <CityMap fit={markers.length > 1} height={300} markers={markers} />
      <label className="small" style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <input
          type="checkbox"
          checked={demoGps}
          data-testid="demo-gps"
          onChange={(e) => {
            // Saved synchronously (localStorage), so a reload right after the click keeps it;
            // the old IndexedDB write was async and could be lost.
            writeDemoGps(e.target.checked);
            setDemoGps(e.target.checked);
          }}
          style={{ marginTop: 3 }}
        />
        <span data-testid="gps-mode">
          {demoGps ? "Демо-GPS увімкнено: рух до цілі симулюється, реальний GPS не використовується." : "Демо-GPS (лише для тестування): симулювати рух замість GPS телефона."}
        </span>
      </label>
    </div>
  );
}

const DEMO_GPS_KEY = "courier:demoGps";

/** Demo GPS is an explicit opt-in: anything but a stored "1" (no storage, private mode) means off. */
function readDemoGps(): boolean {
  try {
    return window.localStorage.getItem(DEMO_GPS_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDemoGps(on: boolean): void {
  try {
    if (on) window.localStorage.setItem(DEMO_GPS_KEY, "1");
    else window.localStorage.removeItem(DEMO_GPS_KEY);
  } catch {
    // storage unavailable: the choice lasts for this page only
  }
}
