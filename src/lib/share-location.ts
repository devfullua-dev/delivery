/**
 * A search link must work for whoever opens it. A personal address is known only to its owner
 * (`at=addr-<id>`), so the link also carries the point itself: `ll=<lat>,<lng>` (5 decimals ≈ 1 m —
 * coarser rounding could move the point across a delivery-zone border). The street name is never put
 * in the URL.
 */
export function formatLl(p: { lat: number; lng: number }): string {
  return `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
}

export function parseLl(raw: string): { lat: number; lng: number } | null {
  const m = /^(-?\d{1,2}(?:\.\d{1,7})?),(-?\d{1,3}(?:\.\d{1,7})?)$/.exec(raw.trim());
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

/**
 * Canonical query for the restaurant list: `ll` present exactly when `at` is a personal address
 * (own address => its exact point; someone else's => the point from the link). Returns null when the
 * current query is already canonical (no redirect loop), otherwise the query string to redirect to.
 */
export function canonicalSearch(current: URLSearchParams, at: string, ll: string | null): string | null {
  const curAt = current.get("at") ?? "";
  const curLl = current.get("ll") || null;
  if (curAt === at && curLl === ll) return null;
  const next = new URLSearchParams();
  if (at) next.set("at", at);
  if (ll) next.set("ll", ll);
  for (const [k, v] of current) if (k !== "at" && k !== "ll" && v !== "") next.set(k, v);
  return next.toString();
}
