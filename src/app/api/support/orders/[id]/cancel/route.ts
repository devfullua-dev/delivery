import { cancelOrder } from "@/lib/domain/cancel";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const POST = route<{ id: string }>(["operator"], async ({ req, viewer, params }) => {
  const body = await readJson<{ reason?: string; refundAmount?: number | null }>(req);
  const reason = (body.reason ?? "").trim();
  if (!reason) throw badRequest("Вкажіть причину скасування");
  if (body.refundAmount !== undefined && body.refundAmount !== null && !Number.isInteger(body.refundAmount)) throw badRequest("Некоректна сума");
  const o = await cancelOrder({ orderId: params.id, actor: { role: "operator", id: viewer!.id }, reason: `operator: ${reason.slice(0, 200)}`, refundAmount: body.refundAmount ?? undefined });
  return json({ status: o.status });
});
