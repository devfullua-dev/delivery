import { operatorRefund } from "@/lib/domain/cancel";
import { refundAmountFromBody } from "@/lib/domain/refund-input";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const POST = route<{ id: string }>(["operator"], async ({ req, viewer, params }) => {
  const body = await readJson<{ amount?: unknown; key?: string; reason?: string }>(req);
  if (!body.key || !/^[A-Za-z0-9-]{8,64}$/.test(body.key)) throw badRequest("Немає ключа ідемпотентності");
  await operatorRefund({ orderId: params.id, amount: refundAmountFromBody(body.amount), clientKey: body.key, operatorId: viewer!.id, reason: (body.reason ?? "operator refund").slice(0, 200) });
  return json({ ok: true });
});
