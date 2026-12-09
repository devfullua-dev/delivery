import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getViewer } from "@/lib/session";
import { KitchenBoard } from "./KitchenBoard";

export const metadata: Metadata = { title: "Кухня", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function KitchenPage() {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "restaurant" || !viewer.restaurantId) redirect("/login");
  return <KitchenBoard restaurantId={viewer.restaurantId} name={viewer.name} />;
}
