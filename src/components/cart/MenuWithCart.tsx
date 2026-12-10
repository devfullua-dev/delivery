"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CartView } from "@/lib/domain/cart";
import type { Dish } from "@/lib/domain/catalog";
import { api, ApiRequestError } from "@/lib/client";
import { formatUAH } from "@/lib/money";
import { LiveBadge, useLive } from "../useLive";
import { useOpenNow } from "../useOpenNow";
import { CartPanel } from "./CartPanel";

interface Props {
  restaurant: { id: number; slug: string; name: string; isOpen: boolean; hours: { open: number; close: number; timeZone: string }; deliverable: boolean };
  dishes: Dish[];
  viewer: { id: number; role: string } | null;
}

export function MenuWithCart({ restaurant, dishes, viewer }: Props) {
  const router = useRouter();
  const isCustomer = viewer?.role === "customer";
  const isOpen = useOpenNow(restaurant.hours, restaurant.isOpen);
  const [cart, setCart] = useState<CartView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const loadCart = useCallback(async () => {
    if (!isCustomer) return;
    try {
      setCart(await api<CartView>("/api/cart"));
    } catch {
      /* offline / transient */
    }
  }, [isCustomer]);

  useEffect(() => {
    void loadCart();
  }, [loadCart]);

  const topics = [`menu:${restaurant.id}`];
  if (isCustomer && viewer) topics.push(`cart:${viewer.id}`);
  if (cart?.restaurant && cart.restaurant.id !== restaurant.id) topics.push(`menu:${cart.restaurant.id}`);

  const live = useLive(
    topics,
    (m) => {
      if (m.type === "menu") {
        router.refresh(); // re-render server component => fresh menu (cache invalidated on change)
        setFlash("Меню оновлено рестораном");
        setTimeout(() => setFlash(null), 3000);
      }
      void loadCart();
    },
    { onPoll: () => { void loadCart(); router.refresh(); }, pollMs: 5000 },
  );

  const qtyOf = (dishId: number) => (cart?.restaurant?.id === restaurant.id ? cart.lines.find((l) => l.dishId === dishId)?.qty ?? 0 : 0);

  const setQty = async (dishId: number, qty: number) => {
    setError(null);
    try {
      setCart(await api<CartView>("/api/cart", { method: "POST", json: { action: "set", dishId, qty } }));
    } catch (e) {
      if (e instanceof ApiRequestError && e.error.code === "OTHER_RESTAURANT") {
        if (window.confirm(`У кошику страви з «${cart?.restaurant?.name ?? "іншого ресторану"}». Очистити кошик і додати цю страву?`)) {
          setCart(await api<CartView>("/api/cart", { method: "POST", json: { action: "set", dishId, qty, replace: true } }));
        }
        return;
      }
      setError(e instanceof Error ? e.message : "Помилка");
      void loadCart();
    }
  };

  const categories = useMemo(() => {
    const m = new Map<string, Dish[]>();
    for (const d of dishes) m.set(d.category, [...(m.get(d.category) ?? []), d]);
    return [...m.entries()];
  }, [dishes]);

  return (
    <div className="layout-menu">
      <section className="stack">
        <div className="row between">
          <h2 style={{ margin: 0 }}>Меню</h2>
          <LiveBadge status={live} />
        </div>
        {flash ? <div className="alert alert-info small">{flash}</div> : null}
        {error ? <div className="alert alert-danger small">{error}</div> : null}
        {categories.map(([cat, list]) => (
          <div key={cat} className="card">
            <h3>{cat}</h3>
            {list.map((d) => {
              const q = qtyOf(d.id);
              return (
                <div key={d.id} className={`dish ${d.is_stopped ? "stopped" : ""}`} data-testid={`dish-${d.id}`}>
                  <div>
                    <div className="bold">{d.name}</div>
                    <div className="small muted">{d.description}</div>
                    <div className="small">
                      {formatUAH(d.price)} {d.is_stopped ? <span className="badge badge-danger">на стопі</span> : null}
                    </div>
                  </div>
                  {isCustomer ? (
                    q > 0 ? (
                      <div className="qty">
                        <button className="btn btn-sm" onClick={() => setQty(d.id, q - 1)} aria-label="Менше">−</button>
                        <span className="bold">{q}</span>
                        <button className="btn btn-sm" disabled={d.is_stopped} onClick={() => setQty(d.id, q + 1)} aria-label="Більше">+</button>
                      </div>
                    ) : (
                      <button className="btn btn-sm" disabled={d.is_stopped || !isOpen || !restaurant.deliverable} onClick={() => setQty(d.id, 1)} data-testid={`add-${d.id}`}>
                        Додати
                      </button>
                    )
                  ) : null}
                </div>
              );
            })}
          </div>
        ))}
      </section>
      <aside className="sticky">
        {isCustomer ? (
          <CartPanel cart={cart} onChange={setCart} />
        ) : (
          <div className="card stack">
            <b>Кошик</b>
            <p className="small muted">Щоб замовити, увійдіть як клієнт.</p>
            <Link className="btn btn-primary" href="/login">Увійти</Link>
          </div>
        )}
      </aside>
    </div>
  );
}
