import type { Metadata } from "next";
import Form from "next/form";
import Link from "next/link";
import { CityMap } from "@/components/CityMap";
import { AutoSubmit } from "@/components/AutoSubmit";
import { db } from "@/lib/db";
import { formatHours, listCuisines, searchRestaurants } from "@/lib/domain/catalog";
import { LANDMARKS } from "@/lib/geo";
import { getViewer } from "@/lib/session";
import { cuisineColor } from "@/lib/ui";

export const metadata: Metadata = {
  title: "Ресторани з доставкою",
  description: "Відкриті зараз ресторани Києва, що доставляють на вашу адресу: українська, італійська, японська кухня, піца, бургери та інше.",
};

type SP = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function HomePage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const viewer = await getViewer();
  const q = one(sp.q).trim().slice(0, 60);
  const cuisine = one(sp.cuisine);
  let at = one(sp.at);

  const addresses =
    viewer?.role === "customer"
      ? await db.read<{ id: number; label: string; street: string; lat: number; lng: number }>(
          "customer_addresses.byUser",
          "SELECT id, label, street, lat, lng FROM customer_addresses WHERE user_id = $1 ORDER BY id",
          [viewer.id],
        )
      : [];
  if (!at && addresses[0]) at = `addr-${addresses[0].id}`;
  let point: { lat: number; lng: number; label: string } | null = null;
  if (at.startsWith("addr-")) {
    const a = addresses.find((x) => `addr-${x.id}` === at);
    if (a) point = { lat: a.lat, lng: a.lng, label: a.street };
  } else if (at.startsWith("lm-")) {
    const l = LANDMARKS.find((x) => `lm-${x.key}` === at);
    if (l) point = { lat: l.lat, lng: l.lng, label: l.label };
  }

  const [restaurants, cuisines] = await Promise.all([searchRestaurants({ point, q, cuisine }), listCuisines()]);

  return (
    <div className="stack">
      <div className="row between">
        <div>
          <h1>Ресторани з доставкою по Києву</h1>
          <p className="muted" style={{ margin: 0 }}>
            {point ? (
              <>Відкриті зараз і доставляють на адресу <b>{point.label}</b></>
            ) : (
              <>Оберіть адресу, щоб побачити лише ресторани, які доставляють до вас</>
            )}
          </p>
        </div>
      </div>

      <Form action="/" className="card filters" id="filters">
        <label>
          Адреса доставки
          <select name="at" defaultValue={at} data-testid="address-select">
            <option value="">— не обрано —</option>
            {addresses.length > 0 ? (
              <optgroup label="Мої адреси">
                {addresses.map((a) => (
                  <option key={a.id} value={`addr-${a.id}`}>
                    {a.label}: {a.street}
                  </option>
                ))}
              </optgroup>
            ) : null}
            <optgroup label="Райони міста">
              {LANDMARKS.map((l) => (
                <option key={l.key} value={`lm-${l.key}`}>
                  {l.label}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <label>
          Ресторан або страва
          <input name="q" defaultValue={q} placeholder="напр. борщ, піца, Сакура" data-testid="search-input" />
        </label>
        <label>
          Кухня
          <select name="cuisine" defaultValue={cuisine}>
            <option value="">Усі кухні</option>
            {cuisines.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <button className="btn btn-primary" type="submit">
          Знайти
        </button>
        <AutoSubmit formId="filters" />
      </Form>

      <div className="layout-menu">
        <section>
          <p className="muted small" data-testid="results-count">
            Знайдено: {restaurants.length}
          </p>
          {restaurants.length === 0 ? (
            <div className="card muted">Нічого не знайдено. Спробуйте іншу адресу або запит.</div>
          ) : (
            <div className="grid grid-cards">
              {restaurants.map((r) => (
                <Link key={r.id} href={`/r/${r.slug}`} className="card r-card" data-testid="restaurant-card">
                  <div className="r-cover" style={{ background: `linear-gradient(135deg, ${cuisineColor(r.cuisine)}, ${cuisineColor(r.cuisine)}aa)` }}>
                    {r.name}
                  </div>
                  <div className="row between">
                    <span className="badge">{r.cuisine}</span>
                    <span className="small">★ {r.rating.toFixed(1)}</span>
                  </div>
                  <div className="small muted">
                    {r.is_open ? `Відкрито · ${formatHours(r.open_min, r.close_min)}` : `Зачинено · ${formatHours(r.open_min, r.close_min)}`} · ~{r.prep_minutes + 20} хв
                  </div>
                  {r.matched_dishes && r.matched_dishes.length > 0 ? <div className="small">Знайдено в меню: {r.matched_dishes.join(", ")}</div> : null}
                </Link>
              ))}
            </div>
          )}
        </section>
        <aside className="sticky hide-mobile">
          <CityMap
            height={420}
            markers={[
              ...restaurants.map((r) => ({ lat: r.lat, lng: r.lng, color: cuisineColor(r.cuisine), size: 5, title: r.name })),
              ...(point ? [{ lat: point.lat, lng: point.lng, color: "#1f1d1a", size: 8, shape: "pin" as const, label: "Ви тут", title: point.label }] : []),
            ]}
          />
        </aside>
      </div>
    </div>
  );
}
