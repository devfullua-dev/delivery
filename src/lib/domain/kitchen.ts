import { db } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { log } from "../log";
import { menuChanged } from "./catalog";
import { cancelOrder } from "./cancel";
import { announce, getOrder, transition } from "./orders";
import type { OrderStatus } from "./status";

export interface KitchenOrder {
  id: string;
  status: OrderStatus;
  created_at: string;
  paid_at: string | null;
  restaurant_deadline: string | null;
  total: number;
  items: { name: string; qty: number; price: number }[];
  courier_name: string | null;
  cancel_reason: string | null;
}

/** Restaurant sees ONLY its own orders and never the customer's phone or address. */
export async function kitchenOrders(restaurantId: number): Promise<KitchenOrder[]> {
  return db.read<KitchenOrder>(
    "kitchen.orders",
    `SELECT o.id::text, o.status, o.created_at, o.paid_at, o.restaurant_deadline, o.total, o.cancel_reason,
            (SELECT name FROM users WHERE id = o.courier_id) AS courier_name,
            (SELECT json_agg(json_build_object('name', oi.name, 'qty', oi.qty, 'price', oi.price)) FROM order_items oi WHERE oi.order_id = o.id) AS items
     FROM orders o
     WHERE o.restaurant_id = $1 AND o.status <> 'pending_payment' AND o.status <> 'payment_failed'
       AND (o.status NOT IN ('delivered', 'cancelled') OR o.updated_at > now() - interval '2 hours')
     ORDER BY o.id DESC LIMIT 100`,
    [restaurantId],
  );
}

/** Another restaurant's order must look like a missing one. */
async function assertOwnOrder(restaurantId: number, orderId: string): Promise<void> {
  const o = await getOrder(db, orderId);
  if (!o || o.restaurant_id !== restaurantId) throw notFound("Замовлення не знайдено");
}

export async function kitchenAccept(restaurantId: number, userId: number, orderId: string): Promise<void> {
  const o = await transition(db, { orderId, to: "cooking", actor: { role: "restaurant", id: userId }, guardRestaurantId: restaurantId, reason: "restaurant accepted" });
  if (!o) {
    await assertOwnOrder(restaurantId, orderId);
    throw conflict("INVALID_TRANSITION", "Замовлення вже не очікує підтвердження (можливо, минув час або його скасовано)");
  }
  await announce(o);
}

export async function kitchenReject(restaurantId: number, userId: number, orderId: string, reason: string): Promise<void> {
  await cancelOrder({ orderId, actor: { role: "restaurant", id: userId }, reason: `restaurant_rejected: ${reason || "без причини"}`, guardRestaurantId: restaurantId });
}

export async function kitchenReady(restaurantId: number, userId: number, orderId: string): Promise<void> {
  const o = await transition(db, { orderId, to: "searching_courier", actor: { role: "restaurant", id: userId }, guardRestaurantId: restaurantId, reason: "food is ready" });
  if (!o) {
    await assertOwnOrder(restaurantId, orderId);
    throw conflict("INVALID_TRANSITION", "Позначити «готово» можна лише замовлення, що готується");
  }
  await announce(o);
}

export async function updateDish(restaurantId: number, dishId: number, patch: { isStopped?: boolean; price?: number }): Promise<void> {
  if (patch.price !== undefined && (!Number.isInteger(patch.price) || patch.price <= 0 || patch.price > 10_000_00)) throw badRequest("Некоректна ціна");
  const rows = await db.write<{ id: number; price: number; is_stopped: boolean }>(
    "dishes.update",
    `UPDATE dishes SET is_stopped = COALESCE($3, is_stopped), price = COALESCE($4, price), updated_at = now()
     WHERE id = $1 AND restaurant_id = $2 RETURNING id, price, is_stopped`,
    [dishId, restaurantId, patch.isStopped ?? null, patch.price ?? null],
  );
  if (!rows[0]) throw notFound("Страву не знайдено");
  log.info("menu.dish_updated", { restaurantId, dishId, ...patch });
  await menuChanged(restaurantId, { dishId, price: rows[0].price, isStopped: rows[0].is_stopped });
}

export async function kitchenMenu(restaurantId: number) {
  return db.read<{ id: number; name: string; category: string; price: number; is_stopped: boolean }>(
    "kitchen.menu",
    "SELECT id, name, category, price, is_stopped FROM dishes WHERE restaurant_id = $1 ORDER BY category, id",
    [restaurantId],
  );
}
