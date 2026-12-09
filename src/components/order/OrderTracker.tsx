"use client";

import { useCallback, useEffect, useState } from "react";
import type { OrderView } from "@/lib/domain/access";
import { cancelReasonLabel, HAPPY_PATH, STATUS_LABEL } from "@/lib/domain/status";
import { api } from "@/lib/client";
import { estimateArrival } from "@/lib/eta";
import { formatUAH } from "@/lib/money";
import { fmtTime, statusBadgeClass } from "@/lib/ui";
import { CityMap, type MapMarker } from "../CityMap";
import { LiveBadge, useLive } from "../useLive";
import { OperatorPanel } from "./OperatorPanel";

export function OrderTracker({ initial }: { initial: OrderView }) {
  const [o, setO] = useState(initial);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setO(await api<OrderView>(`/api/orders/${initial.id}`));
    } catch {
      /* keep last known state */
    }
  }, [initial.id]);

  const live = useLive(
    [`order:${initial.id}`],
    (m) => {
      if (m.type === "pos" && typeof m.lat === "number" && typeof m.lng === "number" && typeof m.at === "string") {
        const pos = { lat: m.lat, lng: m.lng, at: m.at };
        setO((cur) => ({ ...cur, courierPosition: pos, track: cur.track ? [...cur.track, pos] : cur.track }));
      } else void reload();
    },
    { onPoll: () => void reload(), pollMs: 4000, safetyMs: 15000 },
  );

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const eta = estimateArrival({
    status: o.status,
    now,
    restaurant: o.restaurant,
    destination: o.delivery,
    prepMinutes: o.restaurant.prepMinutes,
    acceptedAt: o.timestamps.acceptedAt,
    createdAt: o.createdAt,
    courier: o.courierPosition,
  });

  const markers: MapMarker[] = [{ lat: o.restaurant.lat, lng: o.restaurant.lng, color: "#e4572e", shape: "square", label: o.restaurant.name, size: 6 }];
  if (o.delivery) markers.push({ lat: o.delivery.lat, lng: o.delivery.lng, color: "#1f1d1a", shape: "pin", label: "Доставка", size: 8 });
  if (o.courierPosition) markers.push({ lat: o.courierPosition.lat, lng: o.courierPosition.lng, color: "#2563a8", label: "Кур'єр", size: 8 });

  const step = HAPPY_PATH.indexOf(o.status);
  const cancel = async () => {
    if (!window.confirm("Скасувати замовлення? Кошти повернуться автоматично.")) return;
    try {
      await api(`/api/orders/${o.id}/cancel`, { method: "POST", json: {} });
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Помилка");
    }
  };

  return (
    <div className="stack">
      <div className="row between">
        <div>
          <h1 style={{ marginBottom: 4 }}>Замовлення №{o.id}</h1>
          <div className="row small">
            <span className={statusBadgeClass(o.status)} data-testid="order-status" data-status={o.status}>
              {STATUS_LABEL[o.status]}
            </span>
            <span className="muted">{o.restaurant.name}</span>
            <LiveBadge status={live} />
          </div>
        </div>
        {eta && o.status !== "delivered" && o.status !== "cancelled" ? (
          <div className="card" style={{ padding: "10px 16px" }}>
            <div className="tiny muted">Очікуваний час доставки</div>
            <div className="kpi" data-testid="eta">
              {new Date(eta).toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Kyiv" })}
            </div>
            <div className="tiny muted">≈ {Math.max(1, Math.round((eta - now) / 60000))} хв</div>
          </div>
        ) : null}
      </div>

      {o.status === "cancelled" ? (
        <div className="alert alert-danger" data-testid="cancel-reason">
          Скасовано: {cancelReasonLabel(o.cancelReason)}.{" "}
          {o.paidAmount > 0 ? (o.refundedAmount >= o.refundRequested ? `Повернуто ${formatUAH(o.refundedAmount)}.` : `Повернення ${formatUAH(o.refundRequested)} обробляється…`) : null}
        </div>
      ) : null}
      {o.status === "payment_failed" ? <div className="alert alert-danger">Оплата не пройшла. Кошти не списано, ресторан замовлення не отримав.</div> : null}
      {o.status === "accepted" && o.timestamps.restaurantDeadline ? (
        <div className="alert alert-warn small">
          Чекаємо підтвердження ресторану до {fmtTime(o.timestamps.restaurantDeadline)}. Якщо ресторан не відповість — замовлення скасується, а кошти повернуться автоматично.
        </div>
      ) : null}
      {error ? <div className="alert alert-danger small">{error}</div> : null}

      {o.status !== "cancelled" && o.status !== "payment_failed" ? (
        <div className="steps">
          {HAPPY_PATH.map((s, i) => (
            <div key={s} className={`step ${i < step ? "done" : i === step ? "current" : ""}`}>
              {STATUS_LABEL[s]}
            </div>
          ))}
        </div>
      ) : null}

      <div className="split">
        <div className="stack">
          <CityMap fit height={360} markers={markers} tracks={o.track && o.track.length > 1 ? [{ points: o.track, color: "#2563a8" }] : []} />
          {o.courierPosition ? (
            <div className="tiny muted" data-testid="courier-pos">
              Позиція кур&apos;єра оновлена о {fmtTime(o.courierPosition.at)}
            </div>
          ) : null}
        </div>
        <div className="card stack">
          <div>
            <b>Склад замовлення</b>
            <ul className="list-reset small">
              {o.items.map((it, i) => (
                <li key={i} className="row between">
                  <span>
                    {it.qty} × {it.name}
                  </span>
                  <span>{formatUAH(it.price * it.qty)}</span>
                </li>
              ))}
            </ul>
          </div>
          {o.viewerKind !== "courier" ? (
            <div className="small">
              <div className="row between"><span className="muted">Страви</span><span>{formatUAH(o.subtotal)}</span></div>
              {o.discount > 0 ? <div className="row between"><span className="muted">Знижка {o.promoCode ?? ""}</span><span>−{formatUAH(o.discount)}</span></div> : null}
              <div className="row between"><span className="muted">Доставка</span><span>{formatUAH(o.deliveryFee)}</span></div>
              <div className="row between bold"><span>Разом</span><span>{formatUAH(o.total)}</span></div>
            </div>
          ) : null}
          <div className="small">
            {o.delivery ? <div><span className="muted">Адреса:</span> {o.delivery.address}</div> : o.deliveryArea ? <div><span className="muted">Район:</span> {o.deliveryArea} (точна адреса прихована)</div> : null}
            {o.customerPhone ? <div><span className="muted">Телефон клієнта:</span> {o.customerPhone}</div> : null}
            {o.courier ? <div><span className="muted">Кур&apos;єр:</span> {o.courier.name} {o.courier.phone ? `· ${o.courier.phone}` : ""}</div> : null}
          </div>
          {o.photos && o.photos.length > 0 ? (
            <div className="row">
              {o.photos.map((p) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={p} src={`/api/photos/${p}`} alt="Фото біля дверей" style={{ width: 120, height: 90, objectFit: "cover", borderRadius: 8 }} />
              ))}
            </div>
          ) : null}
          {o.viewerKind === "customer" && o.status === "accepted" ? (
            <button className="btn btn-danger" onClick={cancel}>
              Скасувати замовлення
            </button>
          ) : null}
        </div>
      </div>
      {o.viewerKind === "operator" ? <OperatorPanel order={o} onChanged={reload} /> : null}
    </div>
  );
}
