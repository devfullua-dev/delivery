import { cancelOrder } from "@/lib/domain/cancel";
import { json, route } from "@/lib/http";

/** A customer may cancel only while the restaurant has not accepted yet (full refund). */
export const POST = route<{ id: string }>(["customer"], async ({ viewer, params }) => {
  const o = await cancelOrder({ orderId: params.id, actor: { role: "customer", id: viewer!.id }, reason: "customer_request", guardCustomerId: viewer!.id });
  return json({ status: o.status });
});
