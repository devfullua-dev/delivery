import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { OrderTracker } from "@/components/order/OrderTracker";
import { getOrderView } from "@/lib/domain/access";
import { getViewer } from "@/lib/session";

export const metadata: Metadata = { title: "Відстеження замовлення", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const viewer = await getViewer();
  if (!viewer) redirect(`/login?next=${encodeURIComponent(`/orders/${id}`)}`);
  const view = await getOrderView(viewer, id);
  if (!view) notFound(); // foreign order => 404, indistinguishable from a missing one
  return <OrderTracker initial={view} />;
}
