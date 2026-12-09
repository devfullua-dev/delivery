import { kitchenAccept, kitchenReady, kitchenReject } from "@/lib/domain/kitchen";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const POST = route<{ id: string }>(["restaurant"], async ({ req, viewer, params }) => {
  const body = await readJson<{ action?: string; reason?: string }>(req);
  const rid = viewer!.restaurantId!;
  if (body.action === "accept") await kitchenAccept(rid, viewer!.id, params.id);
  else if (body.action === "reject") await kitchenReject(rid, viewer!.id, params.id, (body.reason ?? "").slice(0, 200));
  else if (body.action === "ready") await kitchenReady(rid, viewer!.id, params.id);
  else throw badRequest("Невідома дія");
  return json({ ok: true });
});
