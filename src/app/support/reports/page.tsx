import type { Metadata } from "next";
import { requireRole } from "@/lib/guard";
import { getViewer } from "@/lib/session";
import { Reports } from "./Reports";

export const metadata: Metadata = { title: "Звіти", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function ReportsPage() {
  const viewer = await getViewer();
  requireRole(viewer, "operator", "/support/reports");
  return <Reports />;
}
