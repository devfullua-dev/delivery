import { NextResponse } from "next/server";
import { PRIVATE_HEADERS, route } from "@/lib/http";
import { SESSION_COOKIE } from "@/lib/session";

export const POST = route("public", async () => {
  const res = NextResponse.json({ ok: true }, { headers: PRIVATE_HEADERS });
  res.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0, httpOnly: true });
  return res;
});
