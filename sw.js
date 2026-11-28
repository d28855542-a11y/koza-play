const V = 'koza-v2', SHELL = ['/', '/style.css', '/app.js', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((x) => x !== V).map((x) => caches.delete(x)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const media = u.pathname.startsWith('/media/');
  if (!media && !SHELL.includes(u.pathname)) return;
  e.respondWith(caches.open(V).then(async (c) => {
    const hit = await c.match(e.request);
    if (media && hit) return hit; // картинки не змінюються
    try { const r = await fetch(e.request); if (r.ok) c.put(e.request, r.clone()); return r; }
    catch (err) { if (hit) return hit; throw err; }
  }));
});
