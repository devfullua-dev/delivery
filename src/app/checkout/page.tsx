import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { getCart } from "@/lib/domain/cart";
import { getViewer } from "@/lib/session";
import { CheckoutForm } from "./CheckoutForm";

export const metadata: Metadata = { title: "Оформлення замовлення", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function CheckoutPage() {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "customer") redirect("/login");
  const [cart, addresses] = await Promise.all([
    getCart(viewer.id),
    db.read<{ id: number; label: string; street: string }>("customer_addresses.byUser", "SELECT id, label, street FROM customer_addresses WHERE user_id = $1 ORDER BY id", [viewer.id]),
  ]);
  return (
    <div className="stack" style={{ maxWidth: 760 }}>
      <h1>Оформлення замовлення</h1>
      <CheckoutForm initialCart={cart} addresses={addresses} customerId={viewer.id} />
    </div>
  );
}
