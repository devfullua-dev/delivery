"use client";

import { useCallback, useEffect, useState } from "react";
import type { DailySummary } from "@/lib/domain/reports";
import { cancelReasonLabel } from "@/lib/domain/status";
import { SUMMARY_POLL_MS } from "@/lib/summary-freshness";
import { api } from "@/lib/client";
import { formatUAH } from "@/lib/money";
import { fmtTime } from "@/lib/ui";

const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });
const daysAgo = (n: number) => new Date(Date.now() - n * 86400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });

export function Reports() {
  const [from, setFrom] = useState(daysAgo(90));
  const [to, setTo] = useState(today());
  const [date, setDate] = useState(today());
  const [summary, setSummary] = useState<DailySummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSummary(await api<DailySummary>(`/api/support/reports/summary?date=${date}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Помилка");
    }
  }, [date]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), SUMMARY_POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  return (
    <div className="stack">
      <h1>Звіти</h1>
      <div className="card stack">
        <h2>Експорт замовлень у CSV</h2>
        <p className="small muted" style={{ margin: 0 }}>
          Потокове вивантаження: файл починає завантажуватися одразу, сервер читає БД курсором порціями по 2000 рядків — пам&apos;ять не росте з обсягом (50 000+ замовлень).
        </p>
        <div className="row" style={{ alignItems: "end" }}>
          <label>
            З
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            По
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <a className="btn btn-primary" href={`/api/support/reports/export?from=${from}&to=${to}`} data-testid="export-csv">
            Завантажити CSV
          </a>
        </div>
      </div>
      <div className="card stack">
        <div className="row between">
          <h2 style={{ margin: 0 }}>Денне зведення</h2>
          <div className="row">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            <button className="btn btn-sm" onClick={() => void load()}>Оновити</button>
          </div>
        </div>
        {error ? <div className="alert alert-danger small">{error}</div> : null}
        {summary ? (
          <>
            <div className="grid grid-cards">
              <div className="card"><div className="tiny muted">Замовлень</div><div className="kpi">{summary.orders}</div></div>
              <div className="card"><div className="tiny muted">Доставлено</div><div className="kpi">{summary.delivered}</div></div>
              <div className="card"><div className="tiny muted">Середній час доставки</div><div className="kpi">{summary.avgDeliveryMinutes ?? "—"} хв</div></div>
              <div className="card"><div className="tiny muted">Скасовано</div><div className="kpi">{summary.cancelled}</div></div>
              <div className="card"><div className="tiny muted">В роботі</div><div className="kpi">{summary.active}</div></div>
              <div className="card"><div className="tiny muted">Виручка (нетто)</div><div className="kpi">{formatUAH(summary.revenue)}</div></div>
            </div>
            <div>
              <b>Скасування за причинами</b>
              {summary.cancellationsByReason.length === 0 ? <div className="muted small">Немає</div> : null}
              <table>
                <tbody>
                  {summary.cancellationsByReason.map((r) => (
                    <tr key={r.reason}><td>{cancelReasonLabel(r.reason) || r.reason}</td><td>{r.count}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="tiny muted">Дані актуальні на {fmtTime(summary.generatedAt)} (відставання від реальних даних — не більше 1 хвилини: кеш ≤ 20 с + автооновлення кожні 30 с).</div>
          </>
        ) : null}
      </div>
    </div>
  );
}
