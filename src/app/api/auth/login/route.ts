import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { badRequest, notFound } from "@/lib/errors";
import { log } from "@/lib/log";
import { PRIVATE_HEADERS, readJson, route } from "@/lib/http";
import { encodeSession, SESSION_COOKIE, sessionCookieOptions, type Role } from "@/lib/session";

export const POST = route("public", async ({ req }) => {
  const body = await readJson<{ userId?: number }>(req);
  if (!Number.isInteger(body.userId)) throw badRequest("Оберіть користувача");
  const rows = await db.read<{ id: number; role: Role; name: string; restaurant_id: number | null }>(
    "users.byId",
    "SELECT id, role, name, restaurant_id FROM users WHERE id = $1",
    [body.userId],
  );
  const u = rows[0];
  if (!u) throw notFound("Користувача не знайдено");
  const res = NextResponse.json({ ok: true, role: u.role }, { headers: PRIVATE_HEADERS });
  res.cookies.set(SESSION_COOKIE, encodeSession({ id: u.id, role: u.role, name: u.name, restaurantId: u.restaurant_id }), sessionCookieOptions);
  log.info("auth.login", { userId: u.id, role: u.role });
  return res;
});
