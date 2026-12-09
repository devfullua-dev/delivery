import { ordersCsvStream } from "@/lib/domain/reports";
import { badRequest } from "@/lib/errors";
import { route } from "@/lib/http";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

export const GET = route(["operator"], async ({ req }) => {
  const sp = new URL(req.url).searchParams;
  const from = new Date(`${sp.get("from") ?? ""}T00:00:00Z`);
  const to = new Date(`${sp.get("to") ?? ""}T00:00:00Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) throw badRequest("Некоректний період");
  to.setUTCDate(to.getUTCDate() + 1); // inclusive end date
  log.info("report.export_started", { from: from.toISOString(), to: to.toISOString() });
  return new Response(ordersCsvStream(from, to), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="orders_${sp.get("from")}_${sp.get("to")}.csv"`,
      "Cache-Control": "private, no-store",
      "X-Accel-Buffering": "no",
    },
  });
});
