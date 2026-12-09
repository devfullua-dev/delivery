"use client";

import { useState } from "react";
import type { OrderView } from "@/lib/domain/access";
import { ACTOR_LABEL, EVENT_KIND_LABEL, eventReasonLabel, STATUS_LABEL, type OrderStatus } from "@/lib/domain/status";
import { api, uuid } from "@/lib/client";
import { formatUAH } from "@/lib/money";
import { fmtDateTime } from "@/lib/ui";

const label = (s: string | null) => (s ? STATUS_LABEL[s as OrderStatus] ?? s : "Створено");

export function OperatorPanel({ order, onChanged }: { order: OrderView; onChanged: () => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [mode, setMode] = useState<"full" | "partial" | "none">("full");
  const [amount, setAmount] = useState("");
  const [extra, setExtra] = useState("");
  const [refundKey, setRefundKey] = useState(() => uuid());
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const available = order.paidAmount - order.refundRequested;

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg({ ok: true, text: ok });
      await onChanged();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Помилка" });
    } finally {
      setBusy(false);
    }
  };

  const cancel = () =>
    run(
      () =>
        api(`/api/support/orders/${order.id}/cancel`, {
          method: "POST",
          json: { reason, refundAmount: mode === "full" ? null : mode === "none" ? 0 : Math.round(Number(amount.replace(",", ".")) * 100) },
        }),
      "Замовлення скасовано",
    );
  const refund = () =>
    run(async () => {
      await api(`/api/support/orders/${order.id}/refund`, { method: "POST", json: { amount: Math.round(Number(extra.replace(",", ".")) * 100), key: refundKey, reason: "operator extra refund" } });
      setRefundKey(uuid());
      setExtra("");
    }, "Повернення поставлено в чергу");

  const canCancel = !["delivered", "cancelled", "payment_failed", "pending_payment"].includes(order.status);
  return (
    <div className="stack">
      <div className="card stack">
        <h2>Дії підтримки</h2>
        <div className="small muted">
          Списано {formatUAH(order.paidAmount)} · заявлено на повернення {formatUAH(order.refundRequested)} · повернуто {formatUAH(order.refundedAmount)}
        </div>
        {msg ? <div className={`alert small ${msg.ok ? "alert-ok" : "alert-danger"}`}>{msg.text}</div> : null}
        {canCancel ? (
          <div className="row" style={{ alignItems: "end" }}>
            <label style={{ flex: 2 }}>
              Причина скасування
              <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="напр. клієнт попросив скасувати" data-testid="op-reason" />
            </label>
            <label>
              Повернення
              <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                <option value="full">Повне ({formatUAH(available)})</option>
                <option value="partial">Часткове</option>
                <option value="none">Без повернення</option>
              </select>
            </label>
            {mode === "partial" ? (
              <label>
                Сума, ₴
                <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" style={{ width: 100 }} />
              </label>
            ) : null}
            <button className="btn btn-danger" disabled={busy || !reason.trim()} onClick={cancel} data-testid="op-cancel">
              Скасувати замовлення
            </button>
          </div>
        ) : null}
        {order.status === "cancelled" && available > 0 ? (
          <div className="row" style={{ alignItems: "end" }}>
            <label>
              Додаткове повернення, ₴ (доступно {formatUAH(available)})
              <input value={extra} onChange={(e) => setExtra(e.target.value)} inputMode="decimal" />
            </label>
            <button className="btn" disabled={busy || !extra} onClick={refund}>
              Повернути
            </button>
          </div>
        ) : null}
      </div>
      <div className="card">
        <h2>Хронологія</h2>
        <div style={{ overflowX: "auto" }}>
          <table data-testid="timeline">
            <thead>
              <tr>
                <th>Сервер отримав</th>
                <th>Час дії (клієнт)</th>
                <th>Подія</th>
                <th>Хто</th>
                <th>Інстанс</th>
                <th>Деталі</th>
              </tr>
            </thead>
            <tbody>
              {(order.events ?? []).map((e) => (
                <tr key={e.id}>
                  <td className="small">{fmtDateTime(e.at)}</td>
                  <td className="small">{e.clientAt ? <span title="час, коли кур'єр виконав дію на пристрої">{fmtDateTime(e.clientAt)}</span> : "—"}</td>
                  <td className="small">
                    {e.kind === "status" ? (
                      <>
                        {label(e.from)} → <b>{label(e.to)}</b>
                      </>
                    ) : (
                      <span className={e.kind === "conflict" ? "badge badge-danger" : "badge"}>{EVENT_KIND_LABEL[e.kind] ?? e.kind}</span>
                    )}
                    {e.reason ? <div className="tiny muted">{eventReasonLabel(e.reason)}</div> : null}
                  </td>
                  <td className="small">
                    {ACTOR_LABEL[e.actorRole] ?? e.actorRole}
                    {e.actorId ? ` #${e.actorId}` : ""}
                  </td>
                  <td className="small"><span className="badge">{e.instance}</span></td>
                  <td className="tiny muted">{e.details ? JSON.stringify(e.details) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="tiny muted">Точок треку: {order.track?.length ?? 0}</div>
      </div>
    </div>
  );
}
