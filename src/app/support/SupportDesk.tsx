"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { CityMap, type MapMarker } from "@/components/CityMap";
import { LiveBadge, useLive } from "@/components/useLive";
import { STATUS_LABEL, type OrderStatus } from "@/lib/domain/status";
import { api } from "@/lib/client";
import { applyOpsEvents, LIVE_FLUSH_MS, LIVE_RELOAD_MIN_MS, type LiveMap, type OpsEvent } from "@/lib/live-map";
import { formatUAH } from "@/lib/money";
import { fmtDateTime, fmtTime, statusBadgeClass } from "@/lib/ui";

interface Found { id: string; status: OrderStatus; created_at: string; total: number; customer_phone: string; customer_name: string; restaurant_name: string }
type Live = LiveMap;

export function SupportDesk() {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Found[] | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [searching, setSearching] = useState(false);

  // Full snapshot: on open, then only when events cannot be applied in place — and never more
  // often than LIVE_RELOAD_MIN_MS (one tab used to re-fetch everything on every event, ~5–6 req/s).
  const lastLoad = useRef(0);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadLive = useCallback(async () => {
    lastLoad.current = Date.now();
    try {
      setLive(await api<Live>("/api/support/live"));
    } catch {
      /* keep */
    }
  }, []);
  const requestReload = useCallback(() => {
    if (reloadTimer.current) return; // one reload already scheduled
    const wait = Math.max(0, lastLoad.current + LIVE_RELOAD_MIN_MS - Date.now());
    reloadTimer.current = setTimeout(() => {
      reloadTimer.current = null;
      void loadLive();
    }, wait);
  }, [loadLive]);
  useEffect(() => {
    void loadLive();
    return () => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current);
    };
  }, [loadLive]);

  // Events are buffered and applied in one batch every LIVE_FLUSH_MS (one render, no request).
  const pending = useRef<OpsEvent[]>([]);
  const liveRef = useRef<Live | null>(null);
  useEffect(() => {
    liveRef.current = live;
  }, [live]);
  useEffect(() => {
    const t = setInterval(() => {
      if (pending.current.length === 0) return;
      const batch = pending.current;
      pending.current = [];
      const cur = liveRef.current;
      if (!cur) return; // first snapshot not loaded yet: it will include these changes
      const r = applyOpsEvents(cur, batch);
      liveRef.current = r.map;
      setLive(r.map);
      if (r.needsReload) requestReload();
    }, LIVE_FLUSH_MS);
    return () => clearInterval(t);
  }, [requestReload]);

  const status = useLive(
    ["ops"],
    (m) => {
      pending.current.push(m as OpsEvent);
    },
    // Redis/SSE down => snapshot every 4 s; healthy => safety refresh every 30 s.
    { onPoll: () => void loadLive(), pollMs: 4000, safetyMs: 30000 },
  );

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    setSearching(true);
    try {
      setFound(await api<Found[]>(`/api/support/search?q=${encodeURIComponent(q)}`));
    } finally {
      setSearching(false);
    }
  };

  const inTransit = live?.orders.filter((o) => o.status === "in_transit" || o.status === "courier_to_restaurant") ?? [];
  const markers: MapMarker[] = [
    ...inTransit.map((o) => ({ lat: o.delivery_lat, lng: o.delivery_lng, color: "#1f1d1a", shape: "pin" as const, size: 5, title: `№${o.id} — адреса доставки` })),
    ...(live?.couriers ?? []).map((c) => ({
      lat: c.lat,
      lng: c.lng,
      color: c.orderId ? (c.status === "in_transit" ? "#2e7d4f" : "#2563a8") : "#9a9187",
      size: 6,
      title: `${c.name}${c.orderId ? ` · №${c.orderId}` : " · вільний"} · ${fmtTime(c.at)}`,
    })),
  ];

  return (
    <div className="stack">
      <div className="row between">
        <h1 style={{ margin: 0 }}>Підтримка</h1>
        <LiveBadge status={status} />
      </div>
      <form className="card row" onSubmit={search}>
        <input style={{ flex: 1 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Номер замовлення або телефон клієнта" data-testid="support-search" />
        <button className="btn btn-primary" disabled={searching || !q.trim()}>
          Знайти
        </button>
      </form>
      {found ? (
        <div className="card">
          {found.length === 0 ? (
            <span className="muted">Нічого не знайдено</span>
          ) : (
            <table>
              <tbody>
                {found.map((o) => (
                  <tr key={o.id}>
                    <td><Link href={`/orders/${o.id}`}>№{o.id}</Link></td>
                    <td>{o.customer_name}<div className="tiny muted">{o.customer_phone}</div></td>
                    <td>{o.restaurant_name}</td>
                    <td className="muted small">{fmtDateTime(o.created_at)}</td>
                    <td>{formatUAH(o.total)}</td>
                    <td><span className={statusBadgeClass(o.status)}>{STATUS_LABEL[o.status]}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ) : null}
      <div className="layout-menu">
        <div className="stack">
          <CityMap height={460} markers={markers} />
          <div className="row tiny muted">
            <span><span className="dot" style={{ background: "#2e7d4f" }} /> везе замовлення</span>
            <span><span className="dot" style={{ background: "#2563a8" }} /> їде в ресторан</span>
            <span><span className="dot" style={{ background: "#9a9187" }} /> вільний</span>
            <span>▼ адреса доставки</span>
            {live ? <span>оновлено {fmtTime(live.at)}</span> : null}
          </div>
        </div>
        <div className="card stack" style={{ maxHeight: 520, overflowY: "auto" }}>
          <b>Кур&apos;єри на зміні: {live?.couriers.length ?? 0}</b>
          <b>Активні замовлення: {live?.orders.length ?? 0}</b>
          <ul className="list-reset small">
            {(live?.orders ?? []).slice(0, 60).map((o) => (
              <li key={o.id} className="row between" style={{ padding: "4px 0" }}>
                <Link href={`/orders/${o.id}`}>№{o.id}</Link>
                <span className="muted">{o.restaurant_name}</span>
                <span className={statusBadgeClass(o.status)}>{STATUS_LABEL[o.status]}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
