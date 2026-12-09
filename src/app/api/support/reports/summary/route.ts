import { dailySummary } from "@/lib/domain/reports";
import { badRequest } from "@/lib/errors";
import { json, route } from "@/lib/http";

export const GET = route(["operator"], async ({ req }) => {
  const date = new URL(req.url).searchParams.get("date") ?? new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw badRequest("Некоректна дата");
  return json(await dailySummary(date));
});
