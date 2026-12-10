"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LiveBadge, useLive } from "@/components/useLive";
import type { KitchenOrder } from "@/lib/domain/kitchen";
import { cancelReasonLabel, STATUS_LABEL } from "@/lib/domain/status";
import { api } from "@/lib/client";
import { formatUAH } from "@/lib/money";
import { fmtTime, statusBadgeClass } from "@/lib/ui";

interface MenuDish {
  id: number;
  name: string;
  category: string;
  price: number;
  is_stopped: boolean;
}

function beep(ctx: AudioContext | null) {
  if (!ctx) return;
  const t = ctx.currentTime;
  [0, 0.25, 0.5].forEach((d, i) => {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = i === 2 ? 1320 : 880;
    g.gain.setValueAtTime(0.0001, t + d);
    g.gain.exponentialRampToValueAtTime(0.3, t + d + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.2);
    o.connect(g).connect(ctx.destination);
    o.start(t + d);
    o.stop(t + d + 0.22);
  });
}

export const SOUND_STORAGE_KEY = "kitchen-sound";
/** on = sound plays; blocked = enabled, but the browser needs one click on the page (autoplay policy); off. */
type SoundState = "off" | "on" | "blocked";

export function KitchenBoard({ restaurantId, name }: { restaurantId: number; name: string }) {
  const [orders, setOrders] = useState<KitchenOrder[]>([]);
  const [menu, setMenu] = useState<MenuDish[]>([]);
  const [tab, setTab] = useState<"orders" | "menu">("orders");
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [sound, setSound] = useState<SoundState>("off");
  const audio = useRef<AudioContext | null>(null);
  const soundWanted = useRef(false);

  /** Creates/resumes the AudioContext; reports "blocked" until the browser allows audio. */
  const armAudio = useCallback(async (): Promise<SoundState> => {
    try {
      audio.current = audio.current ?? new AudioContext();
      if (audio.current.state !== "running") await Promise.race([audio.current.resume(), new Promise((r) => setTimeout(r, 300))]);
      return audio.current.state === "running" ? "on" : "blocked";
    } catch {
      return "blocked";
    }
  }, []);

  // The choice survives reloads (localStorage). After a reload browsers keep audio suspended until the
  // first user gesture, so the page shows "click anywhere" and arms itself on the first click/key.
  useEffect(() => {
    let saved = false;
    try {
      saved = localStorage.getItem(SOUND_STORAGE_KEY) === "on";
    } catch {
      /* private mode */
    }
    if (!saved) return;
    soundWanted.current = true;
    void armAudio().then(setSound);
    const onGesture = () => {
      if (!soundWanted.current) return;
      void armAudio().then((st) => {
        setSound(st);
        if (st === "on") {
          window.removeEventListener("pointerdown", onGesture);
          window.removeEventListener("keydown", onGesture);
        }
      });
    };
    window.addEventListener("pointerdown", onGesture);
    window.addEventListener("keydown", onGesture);
    return () => {
      window.removeEventListener("pointerdown", onGesture);
      window.removeEventListener("keydown", onGesture);
    };
  }, [armAudio]);
  const known = useRef<Set<string> | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api<KitchenOrder[]>("/api/kitchen/orders");
      const fresh = list.filter((o) => o.status === "accepted" && known.current && !known.current.has(o.id));
      if (fresh.length > 0 && soundWanted.current) {
        if (audio.current?.state !== "running") void armAudio().then(setSound);
        beep(audio.current);
      }
      known.current = new Set(list.map((o) => o.id));
      setOrders(list);
    } catch {
      /* keep */
    }
  }, [armAudio]);
  const loadMenu = useCallback(async () => {
    try {
      setMenu(await api<MenuDish[]>("/api/kitchen/menu"));
    } catch {
      /* keep */
    }
  }, []);

  useEffect(() => {
    void load();
    void loadMenu();
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [load, loadMenu]);

  const live = useLive([`kitchen:${restaurantId}`], () => void load(), { onPoll: () => void load(), pollMs: 3000, safetyMs: 15000 });

  const act = async (id: string, action: "accept" | "reject" | "ready") => {
    setError(null);
    let reason: string | undefined;
    if (action === "reject") {
      reason = window.prompt("Причина відмови", "Немає інгредієнтів") ?? undefined;
      if (reason === undefined) return;
    }
    try {
      await api(`/api/kitchen/orders/${id}`, { method: "POST", json: { action, reason } });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Помилка");
    }
    await load();
  };

  const patchDish = async (d: MenuDish, patch: { isStopped?: boolean; price?: number }) => {
    setError(null);
    try {
      await api(`/api/kitchen/dishes/${d.id}`, { method: "PATCH", json: patch });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Помилка");
    }
    await loadMenu();
  };

  const enableSound = async () => {
    soundWanted.current = true;
    try {
      localStorage.setItem(SOUND_STORAGE_KEY, "on");
    } catch {
      /* private mode: works until reload */
    }
    const st = await armAudio();
    setSound(st);
    beep(audio.current);
  };
  const disableSound = () => {
    soundWanted.current = false;
    try {
      localStorage.setItem(SOUND_STORAGE_KEY, "off");
    } catch {
      /* ignore */
    }
    setSound("off");
  };

  const active = orders.filter((o) => !["delivered", "cancelled"].includes(o.status));
  const done = orders.filter((o) => ["delivered", "cancelled"].includes(o.status));

  return (
    <div className="stack">
      <div className="row between">
        <div>
          <h1 style={{ marginBottom: 4 }}>{name}</h1>
          <LiveBadge status={live} />
        </div>
        <div className="row">
          {sound === "off" ? (
            <button className="btn" onClick={() => void enableSound()} data-testid="sound-on">
              🔔 Увімкнути звук
            </button>
          ) : sound === "blocked" ? (
            <button className="btn" onClick={() => void enableSound()} data-testid="sound-blocked" title="Браузер блокує звук до першого кліку на сторінці">
              🔇 Звук увімкнено — клацніть, щоб браузер дозволив
            </button>
          ) : (
            <button className="btn" onClick={disableSound} data-testid="sound-state" title="Вимкнути звук">
              🔔 Звук увімкнено
            </button>
          )}
          <button className={`btn ${tab === "orders" ? "btn-primary" : ""}`} onClick={() => setTab("orders")}>
            Замовлення ({active.length})
          </button>
          <button className={`btn ${tab === "menu" ? "btn-primary" : ""}`} onClick={() => setTab("menu")} data-testid="tab-menu">
            Меню і стоп-лист
          </button>
        </div>
      </div>
      {error ? <div className="alert alert-danger small">{error}</div> : null}
      {tab === "orders" ? (
        <>
          {active.length === 0 ? <div className="card muted">Активних замовлень немає. Нові з&apos;являться тут миттєво зі звуковим сигналом.</div> : null}
          <div className="grid grid-cards">
            {active.map((o) => {
              const left = o.restaurant_deadline ? Math.max(0, Math.round((Date.parse(o.restaurant_deadline) - now) / 1000)) : null;
              return (
                <div key={o.id} className="card stack" data-testid={`kitchen-order-${o.id}`} style={o.status === "accepted" ? { borderColor: "var(--accent)" } : undefined}>
                  <div className="row between">
                    <b>№{o.id}</b>
                    <span className={statusBadgeClass(o.status)}>{o.status === "accepted" ? "Нове" : STATUS_LABEL[o.status]}</span>
                  </div>
                  <ul className="list-reset small">
                    {o.items.map((it, i) => (
                      <li key={i}>
                        {it.qty} × {it.name}
                      </li>
                    ))}
                  </ul>
                  <div className="small muted">
                    {formatUAH(o.total)} · оплачено о {fmtTime(o.paid_at)}
                  </div>
                  {o.status === "accepted" && left !== null ? (
                    <div className={`small bold ${left < 60 ? "pulse" : ""}`} style={{ color: left < 60 ? "var(--danger)" : "var(--warn)" }}>
                      Залишилось на відповідь: {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
                    </div>
                  ) : null}
                  {o.courier_name ? <div className="small">Кур&apos;єр: {o.courier_name}</div> : null}
                  <div className="row">
                    {o.status === "accepted" ? (
                      <>
                        <button className="btn btn-ok" onClick={() => act(o.id, "accept")} data-testid="kitchen-accept">
                          Прийняти
                        </button>
                        <button className="btn btn-danger" onClick={() => act(o.id, "reject")}>
                          Відхилити
                        </button>
                      </>
                    ) : null}
                    {o.status === "cooking" ? (
                      <button className="btn btn-primary" onClick={() => act(o.id, "ready")} data-testid="kitchen-ready">
                        Готово
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          {done.length > 0 ? (
            <div className="card">
              <h3>Завершені за 2 години</h3>
              <table>
                <tbody>
                  {done.map((o) => (
                    <tr key={o.id}>
                      <td>№{o.id}</td>
                      <td>{o.items.map((i) => `${i.qty}×${i.name}`).join(", ")}</td>
                      <td>
                        <span className={statusBadgeClass(o.status)}>{STATUS_LABEL[o.status]}</span> <span className="tiny muted">{cancelReasonLabel(o.cancel_reason)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : (
        <div className="card">
          <table>
            <thead>
              <tr>
                <th>Страва</th>
                <th>Категорія</th>
                <th>Ціна, ₴</th>
                <th>Стоп-лист</th>
              </tr>
            </thead>
            <tbody>
              {menu.map((d) => (
                <tr key={d.id} data-testid={`menu-dish-${d.id}`}>
                  <td>{d.name}</td>
                  <td className="muted">{d.category}</td>
                  <td>
                    <PriceInput key={d.price} value={d.price} onSave={(price) => patchDish(d, { price })} />
                  </td>
                  <td>
                    <button className={`btn btn-sm ${d.is_stopped ? "btn-danger" : ""}`} onClick={() => patchDish(d, { isStopped: !d.is_stopped })} data-testid="toggle-stop">
                      {d.is_stopped ? "На стопі — повернути" : "Поставити на стоп"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function PriceInput({ value, onSave }: { value: number; onSave: (kop: number) => void }) {
  const [v, setV] = useState(String(value / 100));
  const changed = Math.round(Number(v.replace(",", ".")) * 100) !== value;
  return (
    <span className="row" style={{ gap: 6 }}>
      <input value={v} onChange={(e) => setV(e.target.value)} style={{ width: 90 }} inputMode="decimal" aria-label="Ціна" />
      {changed ? (
        <button className="btn btn-sm" onClick={() => onSave(Math.round(Number(v.replace(",", ".")) * 100))}>
          Зберегти
        </button>
      ) : (
        <span className="tiny muted">{formatUAH(value)}</span>
      )}
    </span>
  );
}
