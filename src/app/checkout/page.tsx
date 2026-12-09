import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { addressesForRestaurant } from "@/lib/domain/catalog";
import { getCart } from "@/lib/domain/cart";
import { getViewer } from "@/lib/session";
import { CheckoutForm } from "./CheckoutForm";

export const metadata: Metadata = { title: "Оформлення замовлення", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function CheckoutPage() {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "customer") redirect("/login");
  const cart = await getCart(viewer.id);
  const addresses = await addressesForRestaurant(viewer.id, cart.restaurant?.id ?? null);
  return (
    <div className="stack" style={{ maxWidth: 760 }}>
      <h1>Оформлення замовлення</h1>
      <CheckoutForm initialCart={cart} addresses={addresses} customerId={viewer.id} />
    </div>
  );
}
