"use client";

import Link from "next/link";
import { useState } from "react";
import type { CartView } from "@/lib/domain/cart";
import { api } from "@/lib/client";
import { DELIVERY_FEE, formatUAH } from "@/lib/money";

/** Cart with live stop-list / price-change feedback. The server re-validates everything at checkout. */
export function CartPanel({ cart, onChange, checkoutHref = "/checkout" }: { cart: CartView | null; onChange: (c: CartView) => void; checkoutHref?: string | null }) {
  const [busy, setBusy] = useState(false);
  if (!cart) return <div className="card muted small">Завантаження кошика…</div>;
  if (cart.lines.length === 0) return <div className="card muted" data-testid="cart-empty">Кошик порожній</div>;
  const act = async (action: string) => {
    setBusy(true);
    try {
      onChange(await api<CartView>("/api/cart", { method: "POST", json: { action } }));
    } finally {
      setBusy(false);
    }
  };
  const blocked = cart.hasStopped || cart.hasPriceChanges;
  return (
    <div className="card stack" data-testid="cart">
      <div className="row between">
        <b>Кошик</b>
        {cart.restaurant ? <Link href={`/r/${cart.restaurant.slug}`} className="small muted">{cart.restaurant.name}</Link> : null}
      </div>
      <ul className="list-reset stack" style={{ gap: 8 }}>
        {cart.lines.map((l) => (
          <li key={l.dishId} className="small" data-testid={`cart-line-${l.dishId}`}>
            <div className="row between">
              <span style={{ textDecoration: l.stopped ? "line-through" : undefined }}>
                {l.qty} × {l.name}
              </span>
              <span>{formatUAH(l.price * l.qty)}</span>
            </div>
            {l.stopped ? <div className="badge badge-danger" data-testid="stopped-warning">Страва на стопі — недоступна для замовлення</div> : null}
            {l.priceChanged && !l.stopped ? (
              <div className="badge badge-warn" data-testid="price-changed">
                Ціна змінилась: {formatUAH(l.seenPrice)} → {formatUAH(l.price)}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {cart.hasStopped ? (
        <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => act("remove_stopped")}>
          Прибрати недоступні страви
        </button>
      ) : null}
      {cart.hasPriceChanges ? (
        <button className="btn btn-sm" disabled={busy} onClick={() => act("accept_prices")} data-testid="accept-prices">
          Підтвердити нові ціни
        </button>
      ) : null}
      <div className="row between small">
        <span className="muted">Страви</span>
        <span>{formatUAH(cart.subtotal)}</span>
      </div>
      <div className="row between small">
        <span className="muted">Доставка</span>
        <span>{formatUAH(DELIVERY_FEE)}</span>
      </div>
      <div className="row between bold">
        <span>Разом</span>
        <span>{formatUAH(cart.subtotal + DELIVERY_FEE)}</span>
      </div>
      {checkoutHref ? (
        blocked ? (
          <button className="btn btn-primary btn-block" disabled>
            Оформити замовлення
          </button>
        ) : (
          <Link className="btn btn-primary btn-block" href={checkoutHref} data-testid="go-checkout">
            Оформити замовлення
          </Link>
        )
      ) : null}
    </div>
  );
}
