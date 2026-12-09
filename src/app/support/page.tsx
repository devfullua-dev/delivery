import type { Metadata } from "next";
import { requireRole } from "@/lib/guard";
import { getViewer } from "@/lib/session";
import { SupportDesk } from "./SupportDesk";

export const metadata: Metadata = { title: "Підтримка", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function SupportPage() {
  const viewer = await getViewer();
  requireRole(viewer, "operator", "/support");
  return <SupportDesk />;
}
