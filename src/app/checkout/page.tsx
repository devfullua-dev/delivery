import type { Metadata } from "next";
import { addressesForRestaurant } from "@/lib/domain/catalog";
import { getCart } from "@/lib/domain/cart";
import { requireRole } from "@/lib/guard";
import { getViewer } from "@/lib/session";
import { CheckoutForm } from "./CheckoutForm";

export const metadata: Metadata = { title: "Оформлення замовлення", robots: { index: false } };
export const dynamic = "force-dynamic";

type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function CheckoutPage({ searchParams }: { searchParams: SP }) {
  const preferred = Number((await searchParams).address) || null;
  const viewer = await getViewer();
  requireRole(viewer, "customer", "/checkout");
  const cart = await getCart(viewer.id);
  const addresses = await addressesForRestaurant(viewer.id, cart.restaurant?.id ?? null);
  return (
    <div className="stack" style={{ maxWidth: 760 }}>
      <h1>Оформлення замовлення</h1>
      <CheckoutForm initialCart={cart} addresses={addresses} preferredAddressId={preferred} customerId={viewer.id} />
    </div>
  );
}
