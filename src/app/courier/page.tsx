import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { CourierApp } from "@/components/courier/CourierApp";
import { getViewer } from "@/lib/session";

export const metadata: Metadata = { title: "Кур'єр", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function CourierPage() {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "courier") redirect("/login");
  return <CourierApp courierId={viewer.id} name={viewer.name} />;
}
