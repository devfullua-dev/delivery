import { getCourierState, setShift } from "@/lib/domain/courier";
import { json, readJson, route } from "@/lib/http";

export const POST = route(["courier"], async ({ req, viewer }) => {
  const body = await readJson<{ onShift?: boolean }>(req);
  await setShift(viewer!.id, body.onShift === true);
  return json(await getCourierState(viewer!.id));
});
