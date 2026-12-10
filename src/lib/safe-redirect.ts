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
  if (!isPlainPath(raw) || !isPlainPath(decoded)) return fallback;
  let result: string;
  try {
    const base = "http://same-site.invalid";
    const u = new URL(raw, base);
    if (u.origin !== base) return fallback;
    result = `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return fallback;
  }
  // URL normalisation can CREATE a dangerous path from a harmless-looking one: "/..//evil.example"
  // resolves to the pathname "//evil.example", which a browser reads as another host. So the value we
  // actually return is checked again (raw and percent-decoded), not only the input.
  let resultDecoded: string;
  try {
    resultDecoded = decodeURIComponent(result);
  } catch {
    return fallback;
  }
  // The same for the decoded input: "/..%2f%2fevil" must not become "//evil" in any layer that decodes first.
  let decodedNormalised: string;
  try {
    decodedNormalised = new URL(decoded, "http://same-site.invalid").pathname;
  } catch {
    return fallback;
  }
  return isPlainPath(result) && isPlainPath(resultDecoded) && isPlainPath(decodedNormalised) ? result : fallback;
}

function isPlainPath(v: string): boolean {
  if (!v.startsWith("/") || v.startsWith("//")) return false;
  if (v.includes("\\")) return false;
  if (/[\u0000-\u001f\u007f]/.test(v)) return false;
  if (/^\/+\s*[a-z][a-z0-9+.-]*:/i.test(v)) return false;
  return true;
}
