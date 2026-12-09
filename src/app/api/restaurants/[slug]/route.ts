import { getRestaurant } from "@/lib/domain/catalog";
import { notFound } from "@/lib/errors";
import { route } from "@/lib/http";
import { NextResponse } from "next/server";

/** Public menu JSON (used for live refresh after stop-list / price changes). */
export const GET = route<{ slug: string }>("public", async ({ params }) => {
  const r = await getRestaurant(params.slug);
  if (!r) throw notFound();
  return NextResponse.json(r, { headers: { "Cache-Control": "no-cache" } });
});
