"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CityMap, type MapMarker } from "@/components/CityMap";
import { LiveBadge, useLive } from "@/components/useLive";
import { STATUS_LABEL, type OrderStatus } from "@/lib/domain/status";
import { api } from "@/lib/client";
import { formatUAH } from "@/lib/money";
import { fmtDateTime, fmtTime, statusBadgeClass } from "@/lib/ui";

interface Found { id: string; status: OrderStatus; created_at: string; total: number; customer_phone: string; customer_name: string; restaurant_name: string }
interface Live {
  couriers: { courierId: number; name: string; lat: number; lng: number; at: string; orderId: string | null; status: OrderStatus | null }[];
  orders: { id: string; status: OrderStatus; courier_id: number | null; delivery_lat: number; delivery_lng: number; restaurant_name: string; r_lat: number; r_lng: number }[];
  at: string;
}

export function SupportDesk() {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Found[] | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [searching, setSearching] = useState(false);

  const loadLive = useCallback(async () => {
    try {
      setLive(await api<Live>("/api/support/live"));
    } catch {
      /* keep */
    }
  }, []);
  useEffect(() => {
    void loadLive();
  }, [loadLive]);

  const status = useLive(
    ["ops"],
    (m) => {
      if (m.type === "pos" && typeof m.courierId === "number" && typeof m.lat === "number" && typeof m.lng === "number" && typeof m.at === "string") {
        const { courierId, lat, lng, at } = m as unknown as { courierId: number; lat: number; lng: number; at: string };
        setLive((cur) => (cur ? { ...cur, couriers: cur.couriers.map((c) => (c.courierId === courierId ? { ...c, lat, lng, at } : c)) } : cur));
      } else void loadLive();
    },
    { onPoll: () => void loadLive(), pollMs: 4000, safetyMs: 10000 },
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
