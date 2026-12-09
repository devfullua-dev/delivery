import { addAddress, listAddresses } from "@/lib/domain/addresses";
import { json, readJson, route } from "@/lib/http";

export const GET = route(["customer"], async ({ viewer }) => json(await listAddresses(viewer!.id)));

export const POST = route(["customer"], async ({ req, viewer }) => {
  const body = await readJson<{ label?: unknown; street?: unknown; lat?: unknown; lng?: unknown }>(req);
  return json(await addAddress(viewer!.id, body), { status: 201 });
});
