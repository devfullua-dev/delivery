/**
 * A search link must work for whoever opens it. A personal address is known only to its owner
 * (`at=addr-<id>`), so the link also carries an APPROXIMATE point: `ll=<lat>,<lng>` snapped to the
 * centre of a grid cell of ≈330 × 285 m (in Kyiv). Sharing a search must not hand over someone's
 * home: the point names a neighbourhood, not a building, and the street is never put in the URL.
 * The owner's own list still uses the exact address; whoever opens the link sees the list for that
 * area — the same restaurants, except possibly right at a delivery-zone border.
 */
export const LL_STEP = { lat: 0.003, lng: 0.004 } as const;

export function formatLl(p: { lat: number; lng: number }): string {
  const snap = (v: number, step: number) => (Math.floor(v / step) + 0.5) * step;
  return `${snap(p.lat, LL_STEP.lat).toFixed(4)},${snap(p.lng, LL_STEP.lng).toFixed(4)}`;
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
