import type { Metadata } from "next";
import { db } from "@/lib/db";
import { cached } from "@/lib/redis";
import { safeNextPath } from "@/lib/safe-redirect";
import { getViewer, type Role } from "@/lib/session";
import { LoginPicker, type LoginUser } from "./LoginPicker";

export const metadata: Metadata = { title: "Вхід", robots: { index: false } };
export const dynamic = "force-dynamic";

const ROLE_LABEL: Record<Role, string> = { customer: "клієнт", restaurant: "ресторан", courier: "кур'єр", operator: "оператор підтримки" };
const isRole = (v: unknown): v is Role => typeof v === "string" && v in ROLE_LABEL;
type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function LoginPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  // Only same-site paths: never redirect to another origin (see safeNextPath).
  const next = typeof sp.next === "string" && safeNextPath(sp.next, "") ? safeNextPath(sp.next) : null;
  const role = isRole(sp.role) ? sp.role : null;
  const viewer = sp.denied ? await getViewer() : null;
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
      {viewer && role && next ? (
        <div className="alert alert-warn" data-testid="login-denied">
          Ви увійшли як <b>{viewer.name}</b> ({ROLE_LABEL[viewer.role]}). Сторінка <b>{next}</b> доступна лише для ролі «{ROLE_LABEL[role]}» — оберіть
          такого користувача нижче, і ви повернетеся на неї.
        </div>
      ) : null}
      <LoginPicker users={users} initialRole={role ?? undefined} next={next} />
    </div>
  );
}
