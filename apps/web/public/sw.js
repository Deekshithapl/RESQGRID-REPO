/* RESQGRID service worker: app-shell caching so the app opens offline.
   It never caches API calls; reports written offline live in the page's own outbox and sync when online. */
const SHELL = 'resqgrid-shell-v2';
const TILES = 'resqgrid-tiles-v1';
const SHELL_URLS = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_URLS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => ![SHELL, TILES].includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

async function trim(cacheName, max) {
  const cache = await caches.open(cacheName); const keys = await cache.keys();
  if (keys.length > max) await Promise.all(keys.slice(0, keys.length - max).map((k) => cache.delete(k)));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Map tiles: cache as the user browses, so previously viewed areas still show offline.
  if (url.hostname.endsWith('tile.openstreetmap.org')) {
    event.respondWith(caches.open(TILES).then(async (cache) => {
      const hit = await cache.match(req); if (hit) return hit;
      try { const res = await fetch(req); if (res.ok) { cache.put(req, res.clone()); trim(TILES, 300); } return res; }
      catch { return hit || Response.error(); }
    }));
    return;
  }
  if (url.origin !== self.location.origin) return;      // API and other origins: always go to the network

  // Page navigations: network first, fall back to the cached shell.
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).then((res) => { const copy = res.clone(); caches.open(SHELL).then((c) => c.put('/', copy)); return res; })
      .catch(() => caches.match('/').then((r) => r || new Response('Offline', { status: 503 }))));
    return;
  }
  // Static assets (hashed by Vite): cache first, update in the background.
  event.respondWith(caches.open(SHELL).then(async (cache) => {
    const hit = await cache.match(req);
    const net = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
