import { assertSameCourier, recordLocations, type TrackPointInput } from "@/lib/domain/courier";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

/**
 * Batch of GPS points from the courier app (live or replayed from the offline queue).
 * Body: { courierId?, sentAt?, points: [{ lat, lng, recordedAt | at }] }.
 */
export const POST = route(["courier"], async ({ req, viewer }) => {
  const body = await readJson<{ points?: TrackPointInput[]; sentAt?: unknown; courierId?: unknown }>(req);
  if (!Array.isArray(body.points)) throw badRequest("points обов'язкові");
  assertSameCourier(body.courierId, viewer!.id);
  return json(await recordLocations(viewer!.id, body.points, { sentAt: typeof body.sentAt === "string" ? body.sentAt : undefined }));
});
