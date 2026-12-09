import { recordLocations, type TrackPoint } from "@/lib/domain/courier";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const POST = route(["courier"], async ({ req, viewer }) => {
  const body = await readJson<{ points?: TrackPoint[] }>(req);
  if (!Array.isArray(body.points)) throw badRequest("points обов'язкові");
  return json(await recordLocations(viewer!.id, body.points));
});
