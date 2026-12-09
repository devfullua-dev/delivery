import { readFile } from "node:fs/promises";
import { canSeePhoto } from "@/lib/domain/access";
import { notFound } from "@/lib/errors";
import { route } from "@/lib/http";
import { uploadPath } from "@/lib/uploads";

export const GET = route<{ name: string }>(["customer", "operator", "courier"], async ({ viewer, params }) => {
  if (!/^[0-9a-f-]{36}\.jpg$/.test(params.name)) throw notFound();
  if (!(await canSeePhoto(viewer!, params.name))) throw notFound();
  const buf = await readFile(uploadPath(params.name)).catch(() => null);
  if (!buf) throw notFound("Фото не знайдено");
  return new Response(new Uint8Array(buf), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store" } });
});
