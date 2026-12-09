import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { config } from "./config";

/**
 * Login without registration: the user picks an account from the seed list. The session is a
 * stateless HMAC-signed HttpOnly cookie (no storage round-trip per request, works on every instance
 * and when Redis is down). Role checks happen on the server for every page and API call.
 */
export type Role = "customer" | "restaurant" | "courier" | "operator";
export interface Viewer {
  id: number;
  role: Role;
  name: string;
  restaurantId: number | null;
}

export const SESSION_COOKIE = "dsid";
const MAX_AGE_SEC = 7 * 24 * 3600;

function sign(payload: string): string {
  return createHmac("sha256", config.sessionSecret()).update(payload).digest("base64url");
}

export function encodeSession(v: Viewer): string {
  const payload = Buffer.from(JSON.stringify({ ...v, iat: Math.floor(Date.now() / 1000) })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function decodeSession(token: string | undefined): Viewer | null {
  if (!token) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = Buffer.from(sign(payload));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
  try {
    const v = JSON.parse(Buffer.from(payload, "base64url").toString()) as Viewer & { iat: number };
    if (Date.now() / 1000 - v.iat > MAX_AGE_SEC) return null;
    return { id: v.id, role: v.role, name: v.name, restaurantId: v.restaurantId };
  } catch {
    return null;
  }
}

export async function getViewer(): Promise<Viewer | null> {
  const jar = await cookies();
  return decodeSession(jar.get(SESSION_COOKIE)?.value);
}

export const sessionCookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  path: "/",
  maxAge: MAX_AGE_SEC,
  secure: process.env.COOKIE_SECURE === "true",
};
