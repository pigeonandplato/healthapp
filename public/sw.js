// Offline support. Hand-written: the next-pwa plugin only runs in webpack builds and
// this app builds with Turbopack, so it never produced a service worker.
//
// - Pages: network first, falling back to the last saved copy after 4 seconds.
// - Build files, icons and fonts: saved copy first (their names change every build).
// - Everything else, including Supabase and /api, is left alone.

const CACHE = "health-tracker-v1";
const PAGES = ["/today", "/schedule", "/program", "/progress", "/settings"];
const MAX_ENTRIES = 400;
const PAGE_TIMEOUT_MS = 4000;

const isAsset = (path) => path.startsWith("/_next/static/") || path.startsWith("/icons/") || path === "/manifest.json";

async function savePage(cache, path, response) {
  await cache.put(path, response.clone());
  // Save the scripts and styles the page needs, so it can start offline.
  const html = await response.text();
  const assets = new Set(html.match(/\/_next\/static\/[^"'\\\s)?]+/g) || []);
  await Promise.all(
    [...assets].map(async (url) => {
      if (await cache.match(url)) return;
      const asset = await fetch(url).catch(() => null);
      if (asset && asset.ok) await cache.put(url, asset);
    })
  );
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      Promise.all(
        PAGES.map(async (path) => {
          const response = await fetch(path, { cache: "no-cache" }).catch(() => null);
          if (response && response.ok && !response.redirected) await savePage(cache, path, response);
        })
      )
    )
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

async function trim(cache) {
  const keys = await cache.keys();
  const old = keys.filter((r) => new URL(r.url).pathname.startsWith("/_next/static/")).slice(0, keys.length - MAX_ENTRIES);
  if (keys.length > MAX_ENTRIES) await Promise.all(old.map((r) => cache.delete(r)));
}

async function handlePage(event, path) {
  const cache = await caches.open(CACHE);
  const network = fetch(event.request).then((response) => {
    if (response.ok && !response.redirected && PAGES.includes(path)) {
      event.waitUntil(savePage(cache, path, response.clone()).then(() => trim(cache)).catch(() => {}));
    }
    return response;
  });
  const saved = (await cache.match(path)) || (await cache.match("/today"));
  if (!saved) return network;
  const slow = new Promise((resolve) => setTimeout(() => resolve(saved), PAGE_TIMEOUT_MS));
  return Promise.race([network.catch(() => saved), slow]);
}

async function handleAsset(request) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (!url.pathname.startsWith("/api/")) event.respondWith(handlePage(event, url.pathname));
  } else if (isAsset(url.pathname)) {
    event.respondWith(handleAsset(request));
  }
});
