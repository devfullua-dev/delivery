import { cancelOrder } from "@/lib/domain/cancel";
import { cancelRefundFromBody } from "@/lib/domain/refund-input";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const POST = route<{ id: string }>(["operator"], async ({ req, viewer, params }) => {
  const body = await readJson<{ reason?: string; refund?: unknown; refundAmount?: unknown }>(req);
  const reason = (body.reason ?? "").trim();
  if (!reason) throw badRequest("Вкажіть причину скасування");
  const refundAmount = cancelRefundFromBody(body);
  const o = await cancelOrder({ orderId: params.id, actor: { role: "operator", id: viewer!.id }, reason: `operator: ${reason.slice(0, 200)}`, refundAmount });
  return json({ status: o.status });
});
