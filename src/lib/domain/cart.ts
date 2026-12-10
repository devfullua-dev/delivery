import { db, type Q } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { publish } from "../redis";

export interface CartItem {
  dishId: number;
  qty: number;
  /** Price the customer saw when adding / last confirmed. Used to detect price changes. */
  seenPrice: number;
}

export interface CartLine extends CartItem {
  name: string;
  price: number;
  stopped: boolean;
  priceChanged: boolean;
}

export interface CartView {
  version: number;
  restaurant: { id: number; slug: string; name: string } | null;
  lines: CartLine[];
  subtotal: number;
  hasStopped: boolean;
  hasPriceChanges: boolean;
  /** Set while this cart is being paid (possibly from another device/tab). */
  payingOrderId: string | null;
}

interface CartRow {
  customer_id: number;
  restaurant_id: number | null;
  items: CartItem[];
  version: number;
  paying_order_id: string | null;
}

async function loadRow(q: Q, customerId: number): Promise<CartRow> {
  const rows = await q.read<CartRow>(
    "carts.get",
    `SELECT c.customer_id, c.restaurant_id, c.items, c.version,
            (SELECT o.id::text FROM orders o WHERE o.id = c.checkout_order_id AND o.status = 'pending_payment') AS paying_order_id
     FROM carts c WHERE c.customer_id = $1`,
    [customerId],
  );
  return rows[0] ?? { customer_id: customerId, restaurant_id: null, items: [], version: 0, paying_order_id: null };
}

/** Cart joined with the CURRENT menu: stop-list and price changes are computed on every read. */
export async function getCart(customerId: number, q: Q = db): Promise<CartView> {
  const rows = await q.read<{ version: number; items: CartItem[]; paying: string | null; r_id: number | null; r_slug: string | null; r_name: string | null; dishes: { id: number; name: string; price: number; is_stopped: boolean }[] | null }>(
    "carts.view",
    `SELECT c.version, c.items, r.id AS r_id, r.slug AS r_slug, r.name AS r_name,
            (SELECT o.id::text FROM orders o WHERE o.id = c.checkout_order_id AND o.status = 'pending_payment') AS paying,
            (SELECT json_agg(json_build_object('id', d.id, 'name', d.name, 'price', d.price, 'is_stopped', d.is_stopped))
               FROM dishes d WHERE d.id IN (SELECT (x->>'dishId')::int FROM jsonb_array_elements(c.items) x)) AS dishes
     FROM carts c LEFT JOIN restaurants r ON r.id = c.restaurant_id WHERE c.customer_id = $1`,
    [customerId],
  );
  const row = rows[0];
  if (!row || row.items.length === 0) return { version: row?.version ?? 0, restaurant: null, lines: [], subtotal: 0, hasStopped: false, hasPriceChanges: false, payingOrderId: null };
  const byId = new Map((row.dishes ?? []).map((d) => [d.id, d]));
  const lines: CartLine[] = row.items
    .map((it) => {
      const d = byId.get(it.dishId);
      if (!d) return null;
      return { ...it, name: d.name, price: d.price, stopped: d.is_stopped, priceChanged: d.price !== it.seenPrice };
    })
    .filter((l): l is CartLine => l !== null);
  return {
    version: row.version,
    restaurant: row.r_id && row.r_slug && row.r_name ? { id: row.r_id, slug: row.r_slug, name: row.r_name } : null,
    lines,
    subtotal: lines.filter((l) => !l.stopped).reduce((s, l) => s + l.price * l.qty, 0),
    hasStopped: lines.some((l) => l.stopped),
    hasPriceChanges: lines.some((l) => l.priceChanged),
    payingOrderId: row.paying,
  };
}

/** Optimistic read-modify-write with a version check, so concurrent tabs never lose updates. */
async function mutate(customerId: number, fn: (row: CartRow) => Promise<{ restaurant_id: number | null; items: CartItem[] }>): Promise<CartView> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadRow(db, customerId);
    if (row.paying_order_id) {
      throw conflict("CHECKOUT_IN_PROGRESS", `Цей кошик зараз оплачується (замовлення №${row.paying_order_id}) — дочекайтеся результату оплати`, { orderId: row.paying_order_id });
    }
    const next = await fn(row);
    const updated = await db.write<{ version: number }>(
      "carts.upsert",
      `INSERT INTO carts (customer_id, restaurant_id, items, version, updated_at) VALUES ($1, $2, $3::jsonb, 1, now())
       ON CONFLICT (customer_id) DO UPDATE SET restaurant_id = EXCLUDED.restaurant_id, items = EXCLUDED.items,
         version = carts.version + 1, updated_at = now(), checkout_order_id = NULL
       WHERE carts.version = $4
       RETURNING version`,
      [customerId, next.items.length ? next.restaurant_id : null, JSON.stringify(next.items), row.version],
    );
    if (updated[0]) {
      await publish(`cart:${customerId}`, { type: "cart", version: updated[0].version });
      return getCart(customerId);
    }
  }
  throw conflict("CART_BUSY", "Кошик змінюється одночасно з іншого пристрою, спробуйте ще раз");
}

export async function setCartItem(customerId: number, dishId: number, qty: number, replaceRestaurant: boolean): Promise<CartView> {
  if (!Number.isInteger(qty) || qty < 0 || qty > 50) throw badRequest("Некоректна кількість");
  const dishes = await db.read<{ id: number; restaurant_id: number; price: number; is_stopped: boolean }>(
    "dishes.byId",
    "SELECT id, restaurant_id, price, is_stopped FROM dishes WHERE id = $1",
    [dishId],
  );
  const dish = dishes[0];
  if (!dish) throw notFound("Страву не знайдено");
  if (qty > 0 && dish.is_stopped) throw conflict("DISH_STOPPED", "Страва зараз недоступна (стоп-лист)");
  return mutate(customerId, async (row) => {
    let items = row.items;
    if (row.restaurant_id && row.restaurant_id !== dish.restaurant_id && items.length > 0) {
      if (!replaceRestaurant) throw conflict("OTHER_RESTAURANT", "У кошику страви з іншого ресторану");
      items = [];
    }
    const existing = items.find((i) => i.dishId === dishId);
    if (qty === 0) items = items.filter((i) => i.dishId !== dishId);
    else if (existing) items = items.map((i) => (i.dishId === dishId ? { ...i, qty, seenPrice: dish.price } : i));
    else items = [...items, { dishId, qty, seenPrice: dish.price }];
    return { restaurant_id: dish.restaurant_id, items };
  });
}

/** Customer confirmed the new prices shown in the cart. */
export async function acceptCartPrices(customerId: number): Promise<CartView> {
  const view = await getCart(customerId);
  const prices = new Map(view.lines.map((l) => [l.dishId, l.price]));
  return mutate(customerId, async (row) => ({
    restaurant_id: row.restaurant_id,
    items: row.items.map((i) => ({ ...i, seenPrice: prices.get(i.dishId) ?? i.seenPrice })),
  }));
}

export async function removeStoppedFromCart(customerId: number): Promise<CartView> {
  const view = await getCart(customerId);
  const stopped = new Set(view.lines.filter((l) => l.stopped).map((l) => l.dishId));
  return mutate(customerId, async (row) => ({ restaurant_id: row.restaurant_id, items: row.items.filter((i) => !stopped.has(i.dishId)) }));
}

/** After a successful payment. `checkout_order_id` is kept, so a late "Pay" from another device lands on that order. */
export async function clearCart(customerId: number): Promise<void> {
  await db.write("carts.clear", "UPDATE carts SET items = '[]'::jsonb, restaurant_id = NULL, version = version + 1, updated_at = now() WHERE customer_id = $1", [customerId]);
  await publish(`cart:${customerId}`, { type: "cart" });
}
