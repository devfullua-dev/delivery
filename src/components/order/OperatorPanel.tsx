"use client";

import { useState } from "react";
import type { OrderView } from "@/lib/domain/access";
import { ACTOR_LABEL, EVENT_KIND_LABEL, eventReasonLabel, STATUS_LABEL, type OrderStatus } from "@/lib/domain/status";
import { api, ApiRequestError, uuid } from "@/lib/client";
import { formatUAH, parseUAH } from "@/lib/money";
import { fmtDateTime } from "@/lib/ui";

interface RefundResponse {
  refund: { status: "pending" | "done" | "failed"; error: string | null };
}

const label = (s: string | null) => (s ? STATUS_LABEL[s as OrderStatus] ?? s : "Створено");

export function OperatorPanel({ order, onChanged }: { order: OrderView; onChanged: () => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [mode, setMode] = useState<"full" | "partial" | "none">("full");
  const [amount, setAmount] = useState("");
  const [extra, setExtra] = useState("");
  const [refundKey, setRefundKey] = useState(() => uuid());
  const [retry, setRetry] = useState<{ key: string; kop: number } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const available = order.paidAmount - order.refundRequested;

  /** `fn` may return its own result message (e.g. the provider refused the refund). */
  const run = async (fn: () => Promise<{ ok: boolean; text: string } | void>, ok: string) => {
    setBusy(true);
    setMsg(null);
    try {
      setMsg((await fn()) ?? { ok: true, text: ok });
      await onChanged();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Помилка" });
    } finally {
      setBusy(false);
    }
  };

  // Amounts are typed in hryvnias ("100", "100,50", "100 грн") and sent as integer kopecks.
  const partialKop = parseUAH(amount);
  const partialError = mode !== "partial" || !amount ? null : partialKop === null || partialKop <= 0 ? "Введіть суму, напр. 100 або 100,50" : partialKop > available ? `Не більше ${formatUAH(available)}` : null;
  const extraKop = parseUAH(extra);
  const extraError = !extra ? null : extraKop === null || extraKop <= 0 ? "Введіть суму, напр. 100 або 100,50" : extraKop > available ? `Не більше ${formatUAH(available)}` : null;

  const cancel = () =>
    run(
      async () => {
        await api(`/api/support/orders/${order.id}/cancel`, {
          method: "POST",
          json: mode === "partial" ? { reason, refund: "partial", refundAmount: partialKop } : { reason, refund: mode },
        });
      },
      mode === "partial" && partialKop ? `Замовлення скасовано, повернення ${formatUAH(partialKop)} поставлено в чергу` : "Замовлення скасовано",
    );
  // If the answer is lost (network / 5xx), the SAME key and amount are kept for "Повторити": the server
  // returns the already-made refund instead of re-checking the amount against the reduced limit.
  const refund = (kop: number, key = refundKey) =>
    run(async () => {
      let res: RefundResponse;
      try {
        res = await api<RefundResponse>(`/api/support/orders/${order.id}/refund`, { method: "POST", json: { amount: kop, reason: "operator refund" }, headers: { "Idempotency-Key": key } });
      } catch (e) {
        if (!(e instanceof ApiRequestError) || e.status >= 500) setRetry({ key, kop });
        throw e;
      }
      setRetry(null);
      setRefundKey(uuid());
      setExtra("");
      const r = res.refund;
      if (r.status === "failed") return { ok: false, text: `Повернення ${formatUAH(kop)} не виконано. ${r.error ?? ""}` };
      if (r.status === "done") return { ok: true, text: `Кошти ${formatUAH(kop)} повернено` };
      return { ok: true, text: `Повернення ${formatUAH(kop)} обробляється — платіжний сервіс відповідає повільно; результат з'явиться в історії` };
    }, "");

  const canCancel = !["delivered", "cancelled", "payment_failed", "pending_payment"].includes(order.status);
  const canRefund = (order.status === "cancelled" || order.status === "delivered") && available > 0;
  return (
    <div className="stack">
      <div className="card stack">
        <h2>Дії підтримки</h2>
        <div className="small muted">
          Списано {formatUAH(order.paidAmount)} · заявлено на повернення {formatUAH(order.refundRequested)} · повернуто {formatUAH(order.refundedAmount)}
        </div>
        {msg ? <div className={`alert small ${msg.ok ? "alert-ok" : "alert-danger"}`} data-testid="op-msg">{msg.text}</div> : null}
        {order.refundFailures?.map((f) => (
          <div key={f.at} className="alert alert-danger small" data-testid="op-refund-failed">
            {fmtDateTime(f.at)}: повернення {formatUAH(f.amount)} не виконано. {f.error}
          </div>
        ))}
        {retry ? (
          <div className="alert alert-warn small row between" data-testid="op-refund-retry-box">
            <span>Відповідь на повернення {formatUAH(retry.kop)} не дійшла. Повтор з тим самим ключем не поверне гроші двічі.</span>
            <button className="btn btn-sm" disabled={busy} onClick={() => refund(retry.kop, retry.key)} data-testid="op-refund-retry">
              Повторити
            </button>
          </div>
        ) : null}
        {canCancel ? (
          <div className="row" style={{ alignItems: "end" }}>
            <label style={{ flex: 2 }}>
              Причина скасування
              <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="напр. клієнт попросив скасувати" data-testid="op-reason" />
            </label>
            <label>
              Повернення
              <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} data-testid="op-refund-mode">
                <option value="full">Повне ({formatUAH(available)})</option>
                <option value="partial">Часткове</option>
                <option value="none">Без повернення</option>
              </select>
            </label>
            {mode === "partial" ? (
              <label>
                Сума, ₴
                <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" style={{ width: 120 }} placeholder="напр. 100" data-testid="op-partial-amount" />
                {partialError ? <span className="tiny" style={{ color: "var(--danger)" }}>{partialError}</span> : null}
              </label>
            ) : null}
            <button className="btn btn-danger" disabled={busy || !reason.trim() || (mode === "partial" && (partialKop === null || partialError !== null))} onClick={cancel} data-testid="op-cancel">
              Скасувати замовлення
            </button>
          </div>
        ) : null}
        {canRefund ? (
          <div className="row" style={{ alignItems: "end" }}>
            <label>
              {order.status === "delivered" ? "Часткове повернення" : "Додаткове повернення"}, ₴ (доступно {formatUAH(available)})
              <input value={extra} onChange={(e) => setExtra(e.target.value)} inputMode="decimal" placeholder="напр. 100" data-testid="op-refund-amount" />
              {extraError ? <span className="tiny" style={{ color: "var(--danger)" }}>{extraError}</span> : null}
            </label>
            <button className="btn" disabled={busy || extraKop === null || extraError !== null} onClick={() => extraKop && refund(extraKop)} data-testid="op-refund">
              Повернути{extraKop && !extraError ? ` ${formatUAH(extraKop)}` : ""}
            </button>
            <button className="btn btn-sm" disabled={busy} onClick={() => refund(available)}>
              Повернути все ({formatUAH(available)})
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
