/**
 * `?next=` after login must stay on this site. Browsers treat `//host`, `/\host`, `\\host` and
 * `/%5Chost`-style paths as protocol-relative URLs, so only a plain same-site path is accepted:
 * one leading "/", no second "/" or "\" after it, no backslashes or control characters anywhere,
 * no scheme. Anything else falls back to `fallback`. Used on the server (login page) and the client
 * (before router.push), so neither side can be tricked on its own.
 */
export function safeNextPath(raw: unknown, fallback = "/"): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return fallback;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return fallback;
  }
  for (const v of [raw, decoded]) {
    if (!v.startsWith("/") || v.startsWith("//")) return fallback;
    if (v.includes("\\")) return fallback;
    if (/[\u0000-\u001f\u007f]/.test(v)) return fallback;
    if (/^\/+\s*[a-z][a-z0-9+.-]*:/i.test(v)) return fallback;
  }
  try {
    const base = "http://same-site.invalid";
    const u = new URL(raw, base);
    if (u.origin !== base) return fallback;
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return fallback;
  }
}
