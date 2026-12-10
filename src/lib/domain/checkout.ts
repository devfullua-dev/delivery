import { config } from "../config";
import { db } from "../db";
import { AppError, badRequest, conflict } from "../errors";
import { log } from "../log";
import { DELIVERY_FEE } from "../money";
import { publish } from "../redis";
import { clearCart, getCart } from "./cart";
import { announce, getOrder, transition, SYSTEM, type OrderRow } from "./orders";
import { charge, chargeKey, getCharge } from "./payment-gateway";
import { computeDiscount, findPromo, redeemPromo, releasePromo } from "./promo";

export interface CheckoutInput {
  customerId: number;
  addressId: number;
  idempotencyKey: string;
  promoCode?: string | null;
}

export interface CheckoutResult {
  orderId: string;
  status: OrderRow["status"];
  total: number;
  discount: number;
  replay: boolean;
}

const KEY_RE = /^[A-Za-z0-9_-]{8,80}$/;

/**
 * Checkout = (1) create the order + items + promo redemption in one transaction, keyed by a
 * client idempotency key; (2) charge via the payment stub with key `order:<id>`; (3) CAS the order
 * to "accepted" (visible to the restaurant) or "payment_failed" (promo released, never sent to the
 * restaurant). A double click, a refresh or a retry after a dropped connection reuses the same key,
 * finds the same order and joins the same idempotent charge — never a second order or charge.
 *
 * Two devices / tabs have DIFFERENT keys but ONE cart. The transaction locks the cart row
 * (`FOR UPDATE`) and claims it (`carts.checkout_order_id`), so the second checkout waits for the
 * first, then joins the same order (and its single charge). The partial unique index
 * `orders_one_pending_payment_per_customer` backs this up at the storage level.
 */
export async function checkout(input: CheckoutInput): Promise<CheckoutResult> {
  if (!KEY_RE.test(input.idempotencyKey)) throw badRequest("Некоректний ключ ідемпотентності");
  const existing = await findByKey(input.customerId, input.idempotencyKey);
  if (existing) return resume(existing, true);

  const cart = await getCart(input.customerId);
  if (!cart.restaurant || cart.lines.length === 0) {
    // The other device may have already paid for this cart (cart cleared, claim kept): show that order.
    const claimed = await claimedOrder(input.customerId);
    if (claimed) return resume(claimed, true);
    throw conflict("CART_EMPTY", "Кошик порожній");
  }
  if (cart.hasStopped) {
    throw conflict("DISH_STOPPED", "Деякі страви поставлено на стоп — приберіть їх з кошика", {
      dishes: cart.lines.filter((l) => l.stopped).map((l) => l.name),
    });
  }
  if (cart.hasPriceChanges) {
    throw conflict("PRICE_CHANGED", "Ціни змінилися — підтвердіть нові ціни в кошику", {
      changes: cart.lines.filter((l) => l.priceChanged).map((l) => ({ name: l.name, was: l.seenPrice, now: l.price })),
    });
  }

  const addr = await db.read<{ street: string; lat: number; lng: number; phone: string; in_zone: boolean; is_open: boolean }>(
    "checkout.address",
    `SELECT a.street, a.lat, a.lng, u.phone,
            r.zone @> point(a.lng, a.lat) AS in_zone,
            (CASE WHEN r.open_min = 0 AND r.close_min = 1440 THEN true
                  WHEN r.open_min < r.close_min THEN m.now_min >= r.open_min AND m.now_min < r.close_min
                  ELSE m.now_min >= r.open_min OR m.now_min < r.close_min END) AS is_open
     FROM customer_addresses a JOIN users u ON u.id = a.user_id
     JOIN restaurants r ON r.id = $3,
     (SELECT (extract(hour FROM now() AT TIME ZONE $4) * 60 + extract(minute FROM now() AT TIME ZONE $4))::int AS now_min) m
     WHERE a.id = $1 AND a.user_id = $2`,
    [input.addressId, input.customerId, cart.restaurant.id, config.timezone()],
  );
  const a = addr[0];
  if (!a) throw badRequest("Адресу не знайдено");
  if (!a.in_zone) throw conflict("OUT_OF_ZONE", "Ресторан не доставляє на цю адресу");
  if (!a.is_open) throw conflict("RESTAURANT_CLOSED", "Ресторан зараз зачинений");

  const subtotal = cart.subtotal;
  let discount = 0;
  let promoCode: string | null = null;
  if (input.promoCode && input.promoCode.trim()) {
    const promo = await findPromo(input.promoCode);
    if (!promo || !promo.active) throw conflict("PROMO_UNAVAILABLE", "Промокод не знайдено");
    discount = computeDiscount(promo, subtotal);
    promoCode = promo.code;
  }
  const total = Math.max(0, subtotal - discount) + DELIVERY_FEE;

  let order: OrderRow | null;
  let joined: OrderRow | null = null;
  try {
    order = await db.tx("checkout.create", async (q) => {
      // Serialise every checkout of this customer's cart: a second device waits here for the first one.
      // The claimed order is read by a SEPARATE statement: after waiting for the row lock, READ COMMITTED
      // re-checks only the locked row, so a joined row inserted by the first device would be invisible.
      const locked = await q.write<{ version: number; claimed_id: string | null }>(
        "carts.lockForCheckout",
        "SELECT version, checkout_order_id::text AS claimed_id FROM carts WHERE customer_id = $1 FOR UPDATE",
        [input.customerId],
      );
      const lock = locked[0];
      if (!lock) throw conflict("CART_EMPTY", "Кошик порожній");
      if (lock.claimed_id) {
        const claimed = await getOrder(q, lock.claimed_id);
        if (claimed && claimed.status !== "payment_failed") {
          joined = claimed; // this cart is already being paid / was paid
          return null;
        }
      }
      if (lock.version !== cart.version) throw conflict("CART_CHANGED", "Кошик щойно змінився на іншому пристрої — перевірте його й натисніть «Оплатити» ще раз");
      const rows = await q.write<OrderRow>(
        "orders.create",
        `WITH o AS (
           INSERT INTO orders (customer_id, restaurant_id, idempotency_key, status, delivery_address, delivery_lat, delivery_lng,
                               customer_phone, subtotal, discount, delivery_fee, total, promo_code)
           VALUES ($1, $2, $3, 'pending_payment', $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
           RETURNING *
         ), it AS (
           INSERT INTO order_items (order_id, dish_id, name, price, qty)
           SELECT o.id, x.dish_id, x.name, x.price, x.qty FROM o,
             jsonb_to_recordset($13::jsonb) AS x(dish_id int, name text, price int, qty int)
         ), ev AS (
           INSERT INTO order_events (order_id, kind, to_status, actor_role, actor_id, instance, details)
           SELECT id, 'status', 'pending_payment', 'customer', customer_id, $14,
                  jsonb_build_object('total', total, 'promo', promo_code, 'idempotencyKey', idempotency_key) FROM o
         )
         SELECT * FROM o`,
        [
          input.customerId, cart.restaurant!.id, input.idempotencyKey, a.street, a.lat, a.lng, a.phone,
          subtotal, discount, DELIVERY_FEE, total, promoCode,
          JSON.stringify(cart.lines.filter((l) => !l.stopped).map((l) => ({ dish_id: l.dishId, name: l.name, price: l.price, qty: l.qty }))),
          config.instanceId(),
        ],
      );
      const created = rows[0];
      if (!created) return null; // concurrent request with the same key won the insert
      // Claim the cart; bumping the version makes any concurrent cart edit retry and see the claim.
      await q.write("carts.claim", "UPDATE carts SET checkout_order_id = $2, version = version + 1 WHERE customer_id = $1", [input.customerId, created.id]);
      if (promoCode) await redeemPromo(q, { code: promoCode, orderId: created.id, customerId: input.customerId, discount });
      return created;
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    if ((e as { code?: string }).code === "23505") order = null;
    else throw e;
  }
  if (!order) {
    const again = joined ?? (await findByKey(input.customerId, input.idempotencyKey)) ?? (await pendingOrder(input.customerId));
    if (!again) throw conflict("RETRY", "Спробуйте ще раз");
    if (joined) log.info("checkout.joined_cart_order", { orderId: again.id, customerId: input.customerId });
    return resume(again, true);
  }
  await publish(`cart:${input.customerId}`, { type: "cart" }); // other devices show "payment in progress"
  log.info("checkout.order_created", { orderId: order.id, total, discount, promo: promoCode ?? undefined });
  return resume(order, false);
}

/** Order created from the customer's current cart, if it is still relevant (not failed, recent). */
async function claimedOrder(customerId: number): Promise<OrderRow | null> {
  const rows = await db.read<OrderRow>(
    "carts.claimedOrder",
    `SELECT o.* FROM carts c JOIN orders o ON o.id = c.checkout_order_id
     WHERE c.customer_id = $1 AND o.status <> 'payment_failed' AND o.created_at > now() - interval '10 minutes'`,
    [customerId],
  );
  return rows[0] ?? null;
}

async function pendingOrder(customerId: number): Promise<OrderRow | null> {
  const rows = await db.read<OrderRow>("orders.pendingByCustomer", "SELECT * FROM orders WHERE customer_id = $1 AND status = 'pending_payment'", [customerId]);
  return rows[0] ?? null;
}

async function findByKey(customerId: number, key: string): Promise<OrderRow | null> {
  const rows = await db.read<OrderRow>("orders.byIdempotencyKey", "SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2", [customerId, key]);
  return rows[0] ?? null;
}

function result(o: OrderRow, replay: boolean): CheckoutResult {
  return { orderId: String(o.id), status: o.status, total: o.total, discount: o.discount, replay };
}

/** Drive a pending order through payment. Safe to call any number of times, from any instance. */
export async function resume(o: OrderRow, replay: boolean): Promise<CheckoutResult> {
  if (o.status !== "pending_payment") return result(o, replay);
  const res = await charge(chargeKey(o.id), o.id, o.total);
  if (res.status === "pending") return result(o, replay); // another request is still charging; UI polls
  const after = await settlePayment(o, res.status === "succeeded");
  return result(after ?? (await getOrder(db, o.id)) ?? o, replay);
}

async function settlePayment(o: OrderRow, paid: boolean): Promise<OrderRow | null> {
  if (paid) {
    const upd = await transition(db, { orderId: o.id, to: "accepted", actor: SYSTEM, value: o.total, reason: "payment succeeded" });
    if (upd) {
      await clearCart(o.customer_id);
      await announce(upd);
      await publish(`kitchen:${upd.restaurant_id}`, { type: "new_order", orderId: String(upd.id) });
    }
    return upd;
  }
  const upd = await db.tx("checkout.payment_failed", async (q) => {
    const r = await transition(q, { orderId: o.id, to: "payment_failed", actor: SYSTEM, reason: "payment failed" });
    if (r) await releasePromo(q, r.id);
    return r;
  });
  if (upd) await announce(upd);
  return upd;
}

/**
 * Worker: orders stuck in pending_payment (instance crashed mid-checkout, client went away).
 * The provider is asked by key; a charge that never started or got lost is resolved as failed.
 */
export async function reconcilePendingPayments(): Promise<number> {
  const stuck = await db.read<OrderRow>(
    "orders.pendingPaymentStale",
    "SELECT * FROM orders WHERE status = 'pending_payment' AND created_at < now() - interval '20 seconds' ORDER BY id LIMIT 20",
  );
  for (const o of stuck) {
    const c = await getCharge(chargeKey(o.id));
    if (c && c.status === "pending") continue;
    log.info("payment.reconcile", { orderId: o.id, charge: c?.status ?? "none" });
    await settlePayment(o, c?.status === "succeeded");
  }
  return stuck.length;
}
