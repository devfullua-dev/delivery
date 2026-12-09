import { db } from "@/lib/db";
import { json, route } from "@/lib/http";

/** Search by order number or customer phone (any format: digits are compared). */
export const GET = route(["operator"], async ({ req }) => {
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim();
  const digits = q.replace(/\D/g, "");
  if (!digits) return json([]);
  const rows = await db.read(
    "support.search",
    `SELECT o.id::text, o.status, o.created_at, o.total, o.customer_phone, u.name AS customer_name, r.name AS restaurant_name
     FROM orders o JOIN users u ON u.id = o.customer_id JOIN restaurants r ON r.id = o.restaurant_id
     WHERE ($1::text ~ '^\\d{1,18}$' AND o.id = $1::bigint)
        OR (length($1) >= 6 AND o.customer_id IN (SELECT id FROM users WHERE regexp_replace(phone, '\\D', '', 'g') LIKE '%' || $1))
     ORDER BY o.id DESC LIMIT 50`,
    [digits],
  );
  return json(rows);
});
