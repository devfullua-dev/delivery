"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { CartPanel } from "@/components/cart/CartPanel";
import { useLive } from "@/components/useLive";
import type { CartView } from "@/lib/domain/cart";
import type { DeliveryAddress } from "@/lib/domain/catalog";
import { api, ApiRequestError, uuid } from "@/lib/client";

interface Result {
  orderId: string;
  status: string;
}

const KEY_STORAGE = "checkout-idempotency-key";

/**
 * The idempotency key is created once per checkout attempt and kept in sessionStorage, so a double
 * click, a page refresh or a retry after a dropped connection sends the SAME key and lands on the
 * SAME order / charge. A new key is generated only after a definitive outcome (success or failure).
 */
function currentKey(): string {
  try {
    const k = sessionStorage.getItem(KEY_STORAGE);
    if (k) return k;
    const n = uuid();
    sessionStorage.setItem(KEY_STORAGE, n);
    return n;
  } catch {
    return uuid();
  }
}
function resetKey() {
  try {
    sessionStorage.removeItem(KEY_STORAGE);
  } catch {
    /* ignore */
  }
}

export function CheckoutForm({ initialCart, addresses, preferredAddressId, customerId }: { initialCart: CartView; addresses: DeliveryAddress[]; preferredAddressId: number | null; customerId: number }) {
  const router = useRouter();
  const [cart, setCart] = useState(initialCart);
  const deliverable = addresses.filter((a) => a.in_zone);
  const [addressId, setAddressId] = useState((deliverable.find((a) => a.id === preferredAddressId) ?? deliverable[0])?.id ?? 0);
  const [promo, setPromo] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedOrder, setFailedOrder] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setCart(await api<CartView>("/api/cart"));
    } catch {
      /* ignore */
    }
  }, []);
  useLive([`cart:${customerId}`, ...(cart.restaurant ? [`menu:${cart.restaurant.id}`] : [])], () => void reload(), { onPoll: () => void reload() });

  // If the previous attempt was interrupted (refresh mid-payment), resume it with the same key.
  useEffect(() => {
    try {
      if (sessionStorage.getItem(KEY_STORAGE + ":inflight") === "1") setError("Попередня спроба оплати могла не завершитися — натисніть «Оплатити» ще раз, повторного списання не буде.");
    } catch {
      /* ignore */
    }
  }, []);

  const submit = async () => {
    if (submitting) return; // double-click guard (the server is idempotent anyway)
    setSubmitting(true);
    setError(null);
    setFailedOrder(null);
    const key = currentKey();
    try {
      sessionStorage.setItem(KEY_STORAGE + ":inflight", "1");
    } catch {
      /* ignore */
    }
    try {
      let res: Result | null = null;
      for (let attempt = 0; attempt < 3 && !res; attempt++) {
        try {
          res = await api<Result>("/api/checkout", { method: "POST", json: { addressId, promoCode: promo || null }, headers: { "Idempotency-Key": key } });
        } catch (e) {
          if (e instanceof ApiRequestError) throw e;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); // network error: retry with the same key
        }
      }
      if (!res) throw new Error("Немає зв'язку з сервером. Спробуйте ще раз — повторного списання не буде.");
      try {
        sessionStorage.removeItem(KEY_STORAGE + ":inflight");
      } catch {
        /* ignore */
      }
      if (res.status === "payment_failed") {
        resetKey();
        setFailedOrder(res.orderId);
        setError("Оплата не пройшла. Гроші не списано, замовлення не передано в ресторан. Спробуйте ще раз.");
        return;
      }
      resetKey();
      router.push(`/orders/${res.orderId}`);
    } catch (e) {
      if (e instanceof ApiRequestError) {
        resetKey();
        if (["PRICE_CHANGED", "DISH_STOPPED", "CART_CHANGED"].includes(e.error.code)) void reload();
        setError(e.error.message + (e.error.code === "PROMO_UNAVAILABLE" ? " — можна оформити без промокоду." : ""));
      } else setError(e instanceof Error ? e.message : "Помилка");
    } finally {
      setSubmitting(false);
    }
  };

  if (cart.lines.length === 0)
    return (
      <div className="card muted">
        Кошик порожній. <Link href="/">До ресторанів</Link>
      </div>
    );

  return (
    <div className="split">
      <div className="card stack">
        {cart.payingOrderId ? (
          <div className="alert alert-warn small" data-testid="checkout-paying-elsewhere">
            Цей кошик уже оплачується (замовлення <Link href={`/orders/${cart.payingOrderId}`}>№{cart.payingOrderId}</Link>) — можливо, з іншого
            пристрою чи вкладки. Натискання «Оплатити» тут приведе до того самого замовлення, другого списання не буде.
          </div>
        ) : null}
        <label>
          Адреса доставки
          <select value={addressId || ""} onChange={(e) => setAddressId(Number(e.target.value))} data-testid="checkout-address">
            {addresses.map((a) => (
              <option key={a.id} value={a.id} disabled={!a.in_zone}>
                {a.label}: {a.street}
                {a.in_zone ? "" : " — поза зоною доставки"}
              </option>
            ))}
          </select>
          <Link href="/addresses?back=checkout" className="small" data-testid="checkout-add-address">
            + Інша адреса (обрати на карті)
          </Link>
        </label>
        {deliverable.length === 0 ? (
          <div className="alert alert-danger small" data-testid="checkout-out-of-zone">
            {cart.restaurant?.name ?? "Ресторан"} не доставляє на жодну з ваших адрес. <Link href="/addresses?back=checkout">Додати адресу в зоні доставки</Link> або <Link href="/">обрати ресторан поруч</Link>.
          </div>
        ) : null}
        <label>
          Промокод
          <input value={promo} onChange={(e) => setPromo(e.target.value.toUpperCase())} placeholder="FIRST20 або MINUS200" data-testid="promo-input" />
        </label>
        <div className="small muted">
          <b>FIRST20</b> — −20% на перше замовлення · <b>MINUS200</b> — −200 ₴, перші 100 використань
        </div>
        {error ? (
          <div className="alert alert-danger small" data-testid="checkout-error">
            {error} {failedOrder ? <a href={`/orders/${failedOrder}`}>Деталі</a> : null}
          </div>
        ) : null}
        <button className="btn btn-primary btn-lg" disabled={submitting || cart.hasStopped || cart.hasPriceChanges || !addressId} onClick={submit} data-testid="pay-button">
          {submitting ? "Оплата… (≈2 с)" : "Оплатити"}
        </button>
        <div className="tiny muted">Оплата через тестовий платіжний сервіс. Повторне натискання не створить другого списання.</div>
      </div>
      <CartPanel cart={cart} onChange={setCart} checkoutHref={null} />
    </div>
  );
}
