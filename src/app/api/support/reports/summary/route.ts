import { dailySummary } from "@/lib/domain/reports";
import { badRequest } from "@/lib/errors";
import { json, route } from "@/lib/http";

export const GET = route(["operator"], async ({ req }) => {
  const date = new URL(req.url).searchParams.get("date") ?? new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badRequest("Некоректна дата");
  return json(await dailySummary(date));
});
