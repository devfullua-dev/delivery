import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getViewer } from "@/lib/session";
import { SupportDesk } from "./SupportDesk";

export const metadata: Metadata = { title: "Підтримка", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function SupportPage() {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "operator") redirect("/login");
  return <SupportDesk />;
}
