import { db } from "@/lib/db";
import { liveCouriers } from "@/lib/domain/courier";
import { json, route } from "@/lib/http";

export const GET = route(["operator"], async () => {
  const [couriers, orders] = await Promise.all([
    liveCouriers(),
    db.read(
      "support.activeOrders",
      `SELECT o.id::text, o.status, o.courier_id, o.delivery_lat, o.delivery_lng, r.name AS restaurant_name, r.lat AS r_lat, r.lng AS r_lng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.status IN ('accepted', 'cooking', 'searching_courier', 'courier_to_restaurant', 'in_transit') ORDER BY o.id DESC LIMIT 500`,
    ),
  ]);
  return json({ couriers, orders, at: new Date().toISOString() });
});
