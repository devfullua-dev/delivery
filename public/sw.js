/* Courier offline support. Strategy:
 *  - /_next/static/* (immutable, hashed)   -> cache-first
 *  - navigation to /courier                -> network-first (3 s timeout), fall back to the cached page
 *  - everything else (API)                 -> network only; the app keeps its own queue in IndexedDB
 */
const CACHE = "courier-shell-v1";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(["/courier", "/manifest.webmanifest"]).catch(() => undefined)).then(() => self.skipWaiting()),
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

  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(
      caches.match(req).then(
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
          if (res.ok && !res.redirected) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put("/courier", copy));
          }
          return res;
        })
        .catch(() => caches.match("/courier").then((hit) => hit || new Response("Офлайн: відкрийте сторінку хоча б раз онлайн", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } }))),
    );
  }
});
