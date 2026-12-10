import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CityMap } from "@/components/CityMap";
import { MenuWithCart } from "@/components/cart/MenuWithCart";
import { OpenBadge } from "@/components/cart/OpenBadge";
import { config } from "@/lib/config";
import { addressesForRestaurant, formatHours, getRestaurant } from "@/lib/domain/catalog";
import Link from "next/link";
import { getViewer } from "@/lib/session";
import { cuisineColor } from "@/lib/ui";

type Params = Promise<{ slug: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const r = await getRestaurant((await params).slug);
  if (!r) return { title: "Ресторан не знайдено" };
  return {
    title: `${r.name} — меню та доставка`,
    description: `${r.cuisine} кухня. ${r.dishes.length} страв у меню: ${r.dishes.slice(0, 6).map((d) => d.name).join(", ")}…`,
  };
}

export default async function RestaurantPage({ params }: { params: Params }) {
  const { slug } = await params;
  const [r, viewer] = await Promise.all([getRestaurant(slug), getViewer()]);
  if (!r) notFound();
  // Only customers have addresses; everyone else just browses the menu.
  const addresses = viewer?.role === "customer" ? await addressesForRestaurant(viewer.id, r.id) : null;
  const deliverable = !addresses || addresses.length === 0 || addresses.some((a) => a.in_zone);
  return (
    <div className="stack">
      <div className="card row" style={{ background: `linear-gradient(135deg, ${cuisineColor(r.cuisine)}22, transparent)` }}>
        <div className="stack" style={{ gap: 4, flex: 1, minWidth: 240 }}>
          <h1 style={{ margin: 0 }}>{r.name}</h1>
          <div className="row small muted">
            <span className="badge">{r.cuisine}</span>
            <span>★ {r.rating.toFixed(1)}</span>
            <span>{formatHours(r.open_min, r.close_min)}</span>
            <span>{r.address}</span>
            <OpenBadge open={r.open_min} close={r.close_min} timeZone={config.timezone()} initial={r.is_open} />
          </div>
          <p className="small" style={{ margin: 0 }}>{r.description}</p>
        </div>
        <div style={{ width: 220 }} className="hide-mobile">
          <CityMap fit height={440} zones={[{ points: r.zone, color: cuisineColor(r.cuisine) }]} markers={[{ lat: r.lat, lng: r.lng, color: cuisineColor(r.cuisine), shape: "square", size: 5 }]} />
          <div className="tiny muted" style={{ textAlign: "center" }}>Зона доставки</div>
        </div>
      </div>
      {!deliverable ? (
        <div className="alert alert-danger" data-testid="out-of-zone">
          {r.name} не доставляє на жодну з ваших адрес — меню можна переглянути, але замовити не вийде.{" "}
          <Link href="/">Ресторани, що доставляють до вас</Link>
        </div>
      ) : null}
      <MenuWithCart restaurant={{ id: r.id, slug: r.slug, name: r.name, isOpen: r.is_open, hours: { open: r.open_min, close: r.close_min, timeZone: config.timezone() }, deliverable }} dishes={r.dishes} viewer={viewer ? { id: viewer.id, role: viewer.role } : null} />
    </div>
  );
}
