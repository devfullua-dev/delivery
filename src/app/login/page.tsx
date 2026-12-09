import type { Metadata } from "next";
import { db } from "@/lib/db";
import { cached } from "@/lib/redis";
import { LoginPicker, type LoginUser } from "./LoginPicker";

export const metadata: Metadata = { title: "Вхід", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const users = await cached("cache:login-users", 60, () =>
    db.read<LoginUser>(
      "users.forLogin",
      `SELECT u.id, u.role, u.name, r.name AS restaurant_name,
              (u.role = 'customer' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = u.id)) AS is_new
       FROM users u LEFT JOIN restaurants r ON r.id = u.restaurant_id WHERE u.id < 10000 ORDER BY u.role, u.id`,
    ),
  );
  return (
    <div className="stack">
      <div>
        <h1>Вхід без реєстрації</h1>
        <p className="muted">Оберіть користувача з демо-даних. Сесія зберігається в HttpOnly cookie.</p>
      </div>
      <LoginPicker users={users} />
    </div>
  );
}
