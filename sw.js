const CACHE = 'nafea-tv-20270101-014338';
const BUILD = '20270101-014338';
const SHELL = ['./', 'index.html', 'build.js', 'app.js', 'platform-web.js', 'sw-register.js', 'styles.css', 'icon.png', 'manifest.webmanifest', 'vendor/hls.min.js'];
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {})); });
self.addEventListener('activate', (e) => { e.waitUntil((async () => {
  for (const key of await caches.keys()) { if (key !== CACHE) await caches.delete(key); }
  await self.clients.claim();
})()); });
self.addEventListener('message', (e) => { if (e.data === 'skipWaiting') self.skipWaiting(); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  // Network first: a new build must win over anything cached on the phone.
  e.respondWith(fetch(e.request).then((res) => {
    const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {}); return res;
  }).catch(() => caches.match(e.request).then((hit) => hit || caches.match('index.html'))));
});