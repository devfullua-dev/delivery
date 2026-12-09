import { checkout } from "@/lib/domain/checkout";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const POST = route(["customer"], async ({ req, viewer }) => {
  const body = await readJson<{ addressId?: number; idempotencyKey?: string; promoCode?: string | null }>(req);
  const key = req.headers.get("idempotency-key") ?? body.idempotencyKey;
  if (!Number.isInteger(body.addressId) || !key) throw badRequest("Оберіть адресу");
  const res = await checkout({ customerId: viewer!.id, addressId: body.addressId!, idempotencyKey: key, promoCode: body.promoCode ?? null });
  return json(res, { status: res.replay ? 200 : 201 });
});
