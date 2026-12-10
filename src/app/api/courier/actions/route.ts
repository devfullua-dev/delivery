import { mkdir, writeFile } from "node:fs/promises";
import { applyCourierAction, type ActionKind } from "@/lib/domain/courier";
import { assertSameCourier } from "@/lib/domain/courier";
import { badRequest } from "@/lib/errors";
import { json, route } from "@/lib/http";
import { uploadPath } from "@/lib/uploads";

const MAX_PHOTO = 5 * 1024 * 1024;

/**
 * Courier actions (pickup / deliver), sent live or replayed from the offline queue.
 * multipart/form-data: `meta` = JSON {id, orderId, kind, clientAt}, optional `photo` (image).
 * The photo is stored on the shared volume under the action's UUID, so a re-send overwrites the same
 * file and any instance can serve it.
 */
export const POST = route(["courier"], async ({ req, viewer }) => {
  const form = await req.formData().catch(() => null);
  if (!form) throw badRequest("Очікується multipart/form-data");
  const metaRaw = form.get("meta");
  if (typeof metaRaw !== "string") throw badRequest("Немає meta");
  let meta: { id?: string; orderId?: string; kind?: string; clientAt?: string; courierId?: unknown };
  try {
    meta = JSON.parse(metaRaw) as typeof meta;
  } catch {
    throw badRequest("Некоректний meta");
  }
  if (!meta.id || !meta.orderId || !/^\d+$/.test(meta.orderId) || (meta.kind !== "pickup" && meta.kind !== "deliver") || !meta.clientAt) throw badRequest("Некоректна дія");
  if (!/^[0-9a-f-]{36}$/i.test(meta.id)) throw badRequest("Некоректний id дії");
  assertSameCourier(meta.courierId, viewer!.id);
  let photoName: string | null = null;
  const photo = form.get("photo");
  if (photo instanceof File && photo.size > 0) {
    if (photo.size > MAX_PHOTO) throw badRequest("Фото завелике (макс. 5 МБ)");
    if (!photo.type.startsWith("image/")) throw badRequest("Потрібне зображення");
    photoName = `${meta.id.toLowerCase()}.jpg`;
    await mkdir(uploadPath(), { recursive: true });
    await writeFile(uploadPath(photoName), Buffer.from(await photo.arrayBuffer()));
  }
  if (meta.kind === "deliver" && !photoName) throw badRequest("Для «доставив» потрібне фото біля дверей");
  const res = await applyCourierAction(viewer!.id, { id: meta.id, orderId: meta.orderId, kind: meta.kind as ActionKind, clientAt: new Date(meta.clientAt), photo: photoName });
  return json(res);
});
