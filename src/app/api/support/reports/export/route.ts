import { ordersCsvStream } from "@/lib/domain/reports";
import { config } from "@/lib/config";
import { badRequest } from "@/lib/errors";
import { route } from "@/lib/http";
import { log } from "@/lib/log";
import { isIsoDate, periodRange } from "@/lib/report-period";

export const dynamic = "force-dynamic";

export const GET = route(["operator"], async ({ req }) => {
  const sp = new URL(req.url).searchParams;
  const from = sp.get("from") ?? "";
  const to = sp.get("to") ?? "";
  if (!isIsoDate(from) || !isIsoDate(to) || to < from) throw badRequest("Некоректний період");
  const range = periodRange(from, to, config.timezone()); // calendar days in Europe/Kyiv, like the summary
  log.info("report.export_started", { from, to, tz: config.timezone(), start: range.start.toISOString(), end: range.end.toISOString() });
  return new Response(ordersCsvStream(from, to), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="orders_${from}_${to}.csv"`,
      "Cache-Control": "private, no-store",
      "X-Accel-Buffering": "no",
    },
  });
});
