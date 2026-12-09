import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getViewer } from "@/lib/session";
import { Reports } from "./Reports";

export const metadata: Metadata = { title: "Звіти", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function ReportsPage() {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "operator") redirect("/login");
  return <Reports />;
}
