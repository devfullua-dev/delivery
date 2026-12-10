import { operatorRefund } from "@/lib/domain/cancel";
import { refundAmountFromBody } from "@/lib/domain/refund-input";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

/** Idempotent: the key comes from the `Idempotency-Key` header or `body.key`; a retry returns the same refund. */
export const POST = route<{ id: string }>(["operator"], async ({ req, viewer, params }) => {
  const body = await readJson<{ amount?: unknown; key?: string; reason?: string }>(req);
  const key = req.headers.get("idempotency-key") ?? body.key;
  if (!key || !/^[A-Za-z0-9-]{8,64}$/.test(key)) throw badRequest("Немає ключа ідемпотентності");
  const refund = await operatorRefund({ orderId: params.id, amount: refundAmountFromBody(body.amount), clientKey: key, operatorId: viewer!.id, reason: (body.reason ?? "operator refund").slice(0, 200) });
  return json({ ok: true, refund });
});
