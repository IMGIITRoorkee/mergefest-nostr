// Lets a phone that has opened Chaupal before open it again with no network, so a printed
// notice's QR code can still be checked (#39).
//
// Kept small on purpose: #24 (work offline) plans to build on this same file.
//
// Network first for the page and its built files, falling back to the last copy saved here
// when offline. Data (/api, /.well-known, /calendar) is never cached by this worker; the app
// saves the member list itself.

const CACHE = "chaupal-shell-v2";

// Save the page and the files it loads now, because on the first visit they were fetched
// before this worker was running.
async function saveShell() {
  const cache = await caches.open(CACHE);
  const response = await fetch("/", { cache: "no-cache" });
  if (!isPage(response)) return;
  const html = await response.clone().text();
  await cache.put("/", response);
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  await cache.addAll(assets);
  // A long notice is formatted by a part that loads later. Save it now for offline checks.
  for (const script of assets.filter((path) => path.endsWith(".js"))) {
    const code = await (await cache.match(script)).text();
    const later = code.match(/NoticeMarkdown-[\w-]+\.js/g) ?? [];
    await cache.addAll([...new Set(later)].map((name) => `/assets/${name}`));
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    saveShell()
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

/** Only the app's own HTML page may be saved as "/". */
function isPage(response) {
  return response.ok && (response.headers.get("content-type") ?? "").includes("text/html");
}

function isShell(request) {
  if (request.method !== "GET") return false;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return false;
  if (request.mode === "navigate") return true;
  return url.pathname.startsWith("/assets/");
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (!isShell(request)) return;
  event.respondWith(
    fetch(request)
      .then((response) => {
        // Every page is the same app, so a navigation is saved under "/". But opening an
        // .ics feed or /api/members in a tab is a navigation too, so only save HTML, or the
        // app shell would be replaced by a calendar file.
        const navigate = request.mode === "navigate";
        if (navigate ? isPage(response) : response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(navigate ? "/" : request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE);
        const saved = await cache.match(request.mode === "navigate" ? "/" : request);
        return saved ?? Response.error();
      }),
  );
});
