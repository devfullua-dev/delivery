import { config } from "@/lib/config";
import { dailySummary } from "@/lib/domain/reports";
import { badRequest } from "@/lib/errors";
import { json, route } from "@/lib/http";
import { isIsoDate, todayIn } from "@/lib/report-period";

export const GET = route(["operator"], async ({ req }) => {
  const date = new URL(req.url).searchParams.get("date") ?? todayIn(config.timezone());
  if (!isIsoDate(date)) throw badRequest("Некоректна дата");
  return json(await dailySummary(date));
});
