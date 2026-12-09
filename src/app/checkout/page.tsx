import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { addressesForRestaurant } from "@/lib/domain/catalog";
import { getCart } from "@/lib/domain/cart";
import { getViewer } from "@/lib/session";
import { CheckoutForm } from "./CheckoutForm";

export const metadata: Metadata = { title: "Оформлення замовлення", robots: { index: false } };
export const dynamic = "force-dynamic";

type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function CheckoutPage({ searchParams }: { searchParams: SP }) {
  const preferred = Number((await searchParams).address) || null;
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "customer") redirect("/login");
  const cart = await getCart(viewer.id);
  const addresses = await addressesForRestaurant(viewer.id, cart.restaurant?.id ?? null);
  return (
    <div className="stack" style={{ maxWidth: 760 }}>
      <h1>Оформлення замовлення</h1>
      <CheckoutForm initialCart={cart} addresses={addresses} preferredAddressId={preferred} customerId={viewer.id} />
    </div>
  );
}
