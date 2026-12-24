/* global self, caches, fetch, URL, AbortController, setTimeout, clearTimeout, Response */
/* Chaupal offline service worker (hand-written, no dependencies).
 *
 * - Page loads: network-first, but if the network has not answered within a few seconds and we
 *   have a saved copy, the saved copy is used (so a dead Wi-Fi connection does not hang the app).
 * - /assets/*: cache-first. Vite hashes these names, so a saved file never goes stale.
 * - On install and on every successful page load, every /assets file that index.html points to is
 *   saved, and saved /assets files that index.html no longer points to are deleted.
 * - Never touches: /api, /.well-known, /calendar, non-GET requests, other origins (the relay).
 * - No skipWaiting(): a new worker waits until old tabs close, so an open page never mixes versions.
 */
const CACHE = "chaupal-shell-v1";
const NEVER_CACHE = ["/api", "/.well-known", "/calendar"];
const PAGE_TIMEOUT_MS = 4000;

function isNeverCached(url) {
  return NEVER_CACHE.some((p) => url.pathname === p || url.pathname.startsWith(p + "/"));
}

function assetsIn(html) {
  const found = new Set();
  for (const m of html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)) {
    found.add(m[1]);
  }
  return [...found];
}

/** Save the /assets files the page needs; drop saved ones it no longer uses. */
async function syncAssets(cache, html) {
  const wanted = assetsIn(html);
  if (wanted.length === 0) return; // unexpected page: keep what we have
  await Promise.all(
    wanted.map(async (path) => {
      if (await cache.match(path)) return;
      try {
        const res = await fetch(path);
        if (res.ok) await cache.put(path, res);
      } catch {
        // offline right now: it will be saved on the next successful visit
      }
    }),
  );
  const keep = new Set(wanted.map((p) => new URL(p, self.location.origin).href));
  for (const request of await cache.keys()) {
    const u = new URL(request.url);
    if (u.pathname.startsWith("/assets/") && !keep.has(u.href)) {
      await cache.delete(request);
    }
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch("/index.html");
        if (res.ok) {
          await cache.put("/index.html", res.clone());
          await syncAssets(cache, await res.text());
        }
        const manifest = await fetch("/manifest.webmanifest");
        if (manifest.ok) await cache.put("/manifest.webmanifest", manifest);
      } catch {
        // installed while offline: the first online page load will fill the cache
      }
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      const cache = await caches.open(CACHE);
      const saved = await cache.match("/index.html");
      if (saved) await syncAssets(cache, await saved.text());
    })(),
  );
});

async function pageFirst(request, event) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match("/index.html");
  const controller = new AbortController();
  // Only give up on the network if we have something to show instead.
  const timer = saved ? setTimeout(() => controller.abort(), PAGE_TIMEOUT_MS) : null;
  try {
    const res = await fetch(request, { signal: controller.signal });
    clearTimeout(timer);
    const isHtml = (res.headers.get("content-type") || "").includes("text/html");
    if (res.ok && isHtml) {
      const forCache = res.clone();
      const forText = res.clone();
      event.waitUntil(
        cache
          .put("/index.html", forCache)
          .then(async () => syncAssets(cache, await forText.text())),
      );
    }
    return res;
  } catch {
    clearTimeout(timer);
    return saved || Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isNeverCached(url)) return;

  if (req.mode === "navigate") {
    event.respondWith(pageFirst(req, event));
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      }),
    );
    return;
  }

  if (url.pathname === "/manifest.webmanifest" || url.pathname.startsWith("/icons/")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || Response.error())),
    );
  }
});
