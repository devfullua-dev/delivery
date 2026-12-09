import { updateDish } from "@/lib/domain/kitchen";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const PATCH = route<{ id: string }>(["restaurant"], async ({ req, viewer, params }) => {
  const body = await readJson<{ isStopped?: boolean; price?: number }>(req);
  const id = Number(params.id);
  if (!Number.isInteger(id)) throw badRequest("Некоректний id");
  await updateDish(viewer!.restaurantId!, id, { isStopped: typeof body.isStopped === "boolean" ? body.isStopped : undefined, price: body.price });
  return json({ ok: true });
});
