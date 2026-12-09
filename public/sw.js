/* Courier offline support. Strategy:
 *  - /_next/static/* (immutable, hashed)   -> cache-first
 *  - navigation to /courier                -> network-first (3 s timeout), fall back to the cached page
 *  - everything else (API)                 -> network only; the app keeps its own queue in IndexedDB
 * When /courier is (re)cached, every /_next/static asset referenced by the HTML is cached too, so the
 * page also boots offline right after the very first online visit.
 */
const CACHE = "courier-shell-v2";

async function cacheShell(response) {
  const cache = await caches.open(CACHE);
  const html = await response.clone().text();
  await cache.put("/courier", response);
  const assets = new Set();
  for (const m of html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)) assets.add(m[1]);
  for (const m of html.matchAll(/\?"(\/_next\/static\/[^"\]+\.(?:js|css))\?"/g)) assets.add(m[1]);
  await Promise.all(
    [...assets, "/manifest.webmanifest", "/icon.svg"].map(async (u) => {
      if (await cache.match(u)) return;
      try {
        const r = await fetch(u);
        if (r.ok) await cache.put(u, r);
      } catch (_) {
        /* best effort */
      }
    }),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    fetch("/courier", { credentials: "include" })
      .then((res) => (res.ok && !res.redirected ? cacheShell(res) : undefined))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/_next/static/") || url.pathname === "/icon.svg" || url.pathname === "/manifest.webmanifest") {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
    return;
  }

  if (req.mode === "navigate" && url.pathname === "/courier") {
    event.respondWith(
      Promise.race([fetch(req), timeout(3000)])
        .then((res) => {
          if (res.ok && !res.redirected) event.waitUntil(cacheShell(res.clone()));
          return res;
        })
        .catch(() =>
          caches.match("/courier").then(
            (hit) => hit || new Response("Офлайн: відкрийте сторінку хоча б раз онлайн", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } }),
          ),
        ),
    );
  }
});
