// Lets the page open without a connection. It only keeps the page's own files;
// your folders are in the device's storage, not here. Nothing is sent anywhere.
const CACHE = 'post-folders-v2';
const FILES = ['./', './index.html', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  // Only this app's own old caches; other sites on the same address are left alone.
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('post-folders-') && k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
// Show the saved copy at once, and refresh it in the background for next time.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const net = caches.open(CACHE).then(c => fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }));
  e.waitUntil(net.catch(() => {}));
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => hit || net));
});
