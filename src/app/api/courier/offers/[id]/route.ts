import { acceptOffer, declineOffer } from "@/lib/domain/dispatch";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const POST = route<{ id: string }>(["courier"], async ({ req, viewer, params }) => {
  const body = await readJson<{ action?: string }>(req);
  if (!/^[0-9a-f-]{36}$/i.test(params.id)) throw badRequest("Некоректний id");
  if (body.action === "accept") return json(await acceptOffer(viewer!.id, params.id));
  if (body.action === "decline") {
    await declineOffer(viewer!.id, params.id);
    return json({ ok: true });
  }
  throw badRequest("Невідома дія");
});
