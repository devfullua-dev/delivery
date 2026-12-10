"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { api, ApiRequestError } from "@/lib/client";
import { safeNextPath } from "@/lib/safe-redirect";

export interface LoginUser {
  id: number;
  role: "customer" | "restaurant" | "courier" | "operator";
  name: string;
  restaurant_name: string | null;
  is_new: boolean;
}

const GROUPS: { role: LoginUser["role"]; title: string; home: string }[] = [
  { role: "customer", title: "Клієнти (200)", home: "/" },
  { role: "restaurant", title: "Ресторани (40)", home: "/kitchen" },
  { role: "courier", title: "Кур'єри (30)", home: "/courier" },
  { role: "operator", title: "Оператори підтримки (2)", home: "/support" },
];

export function LoginPicker({ users, initialRole = "customer", next = null }: { users: LoginUser[]; initialRole?: LoginUser["role"]; next?: string | null }) {
  const router = useRouter();
  const [role, setRole] = useState<LoginUser["role"]>(initialRole);
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const list = useMemo(
    () => users.filter((u) => u.role === role && (!q || `${u.name} ${u.restaurant_name ?? ""} ${u.id}`.toLowerCase().includes(q.toLowerCase()))),
    [users, role, q],
  );
  const login = async (u: LoginUser) => {
    setBusy(u.id);
    setError(null);
    try {
      await api("/api/auth/login", { method: "POST", json: { userId: u.id } });
      const home = GROUPS.find((g) => g.role === u.role)?.home ?? "/";
      // Re-validated on the client too: a crafted prop/URL can never send the user off-site.
      router.push(next && u.role === initialRole ? safeNextPath(next, home) : home);
      router.refresh();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : "Не вдалося увійти");
      setBusy(null);
    }
  };
  return (
    <div className="card stack">
      <div className="row">
        {GROUPS.map((g) => (
          <button key={g.role} className={`btn btn-sm ${role === g.role ? "btn-primary" : ""}`} onClick={() => setRole(g.role)} data-testid={`role-${g.role}`}>
            {g.title}
          </button>
        ))}
        <div className="spacer" />
        <input placeholder="Пошук за іменем або id" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Пошук користувача" />
      </div>
      {role === "customer" ? <p className="small muted">Клієнти з позначкою «новий» ще не мають замовлень — для них діє промокод FIRST20.</p> : null}
      {role === "courier" ? <p className="small muted">Кур&apos;єри 401–420 керуються симулятором; 421–430 — вільні для ручного тестування.</p> : null}
      {error ? <div className="alert alert-danger">{error}</div> : null}
      <div className="login-grid">
        {list.map((u) => (
          <button key={u.id} className="btn login-btn" disabled={busy !== null} onClick={() => login(u)} data-testid={`login-${u.id}`}>
            <span className="tiny muted">#{u.id}</span> {u.name} {u.is_new ? <span className="badge badge-accent">новий</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}
