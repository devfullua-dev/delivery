import type { Metadata } from "next";
import { CourierApp } from "@/components/courier/CourierApp";
import { requireRole } from "@/lib/guard";
import { getViewer } from "@/lib/session";

export const metadata: Metadata = { title: "Кур'єр", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function CourierPage() {
  const viewer = await getViewer();
  requireRole(viewer, "courier", "/courier");
  return <CourierApp courierId={viewer.id} name={viewer.name} />;
}
