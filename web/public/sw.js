/* Chaupal offline service worker (hand-written, no dependencies).
 *
 * - index.html / navigations: NETWORK-FIRST. Online you always get the newest build;
 *   offline you get the last copy that was saved.
 * - /assets/*: CACHE-FIRST. Vite hashes these file names, so a cached file never goes stale.
 * - Never touches: /api, /.well-known, /calendar, non-GET requests, other origins (the relay).
 * - No skipWaiting(): a new worker waits until every tab running the old one is closed, so an
 *   open page never mixes old and new files. The new version runs on the next full load.
 */
const CACHE = 'chaupal-shell-v1'; // bump when this file's caching rules change
const SHELL = ['/', '/index.html', '/manifest.webmanifest'];
const NEVER_CACHE = ['/api', '/.well-known', '/calendar'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {}),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  );
});

function isNeverCached(url) {
  return NEVER_CACHE.some((p) => url.pathname === p || url.pathname.startsWith(p + '/'));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isNeverCached(url)) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put('/index.html', copy));
          }
          return res;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE);
          return (await cache.match('/index.html')) || (await cache.match('/')) || Response.error();
        }),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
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

  if (url.pathname === '/manifest.webmanifest' || url.pathname.startsWith('/icons/')) {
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
