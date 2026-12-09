import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { listAddresses } from "@/lib/domain/addresses";
import { getCart } from "@/lib/domain/cart";
import { getRestaurant } from "@/lib/domain/catalog";
import { getViewer } from "@/lib/session";
import { cuisineColor } from "@/lib/ui";
import { AddressForm } from "./AddressForm";

export const metadata: Metadata = { title: "Адреси доставки", robots: { index: false } };
export const dynamic = "force-dynamic";

type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function AddressesPage({ searchParams }: { searchParams: SP }) {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "customer") redirect("/login");
  const back = (await searchParams).back === "checkout" ? "checkout" : "home";
  const [addresses, cart] = await Promise.all([listAddresses(viewer.id), getCart(viewer.id)]);
  // When coming from checkout, show the zone of the restaurant in the cart so the point can be picked inside it.
  const restaurant = back === "checkout" && cart.restaurant ? await getRestaurant(cart.restaurant.slug) : null;
  return (
    <div className="stack" style={{ maxWidth: 900 }}>
      <h1>Адреси доставки</h1>
      <AddressForm
        addresses={addresses}
        back={back}
        zone={restaurant ? { name: restaurant.name, points: restaurant.zone, color: cuisineColor(restaurant.cuisine) } : null}
      />
    </div>
  );
}
