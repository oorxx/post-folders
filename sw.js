// Lets the app open without a connection. It only keeps the app's own files;
// your folders are in the device's storage, not here.
//
// The page (index.html) and the sync engine (sync-core.js) must always match, so they are only ever
// stored together: when the app opens, both are fetched fresh and kept as a pair. If that takes more
// than 3 seconds or fails, the saved pair is used. Other files (icons, manifest) open from the saved
// copy at once and are refreshed in the background.
const CACHE = 'post-folders-v6';
const FILES = ['./', './index.html', './sync-core.js', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png'];
const WAIT = 3000;
const abs = f => new URL(f, self.registration.scope).href;
const PAGES = [abs('./'), abs('./index.html')];
const CORE = abs('./sync-core.js');
const saved = (req, o) => caches.open(CACHE).then(c => c.match(req, o));

self.addEventListener('install', e => {
  // Straight from the server, past the browser's own short-term cache, so the files match each other.
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  // Only this app's own old caches; other sites on the same address are left alone.
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('post-folders-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function fresh(url) {
  const r = await fetch(url, { cache: 'no-cache', credentials: 'same-origin' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  // A page that came through a redirect can't be handed to the browser as it is.
  return r.redirected ? new Response(await r.blob(), { status: r.status, statusText: r.statusText, headers: r.headers }) : r;
}
// Both new, or neither: the saved page and engine are only replaced together.
async function freshPair(url) {
  const [page, core] = await Promise.all([fresh(url), fresh(CORE)]);
  const c = await caches.open(CACHE);
  await Promise.all([c.put(CORE, core), ...PAGES.map(k => c.put(k, page.clone()))]);
  return page;
}
function openPage(e) {
  const net = freshPair(e.request.url);
  e.waitUntil(net.catch(() => {}));   // even when it's slow, the next start gets the new pair
  return new Promise(resolve => {
    let done = false;
    const fallback = () => {
      if (done) return;
      done = true;
      saved(e.request, { ignoreSearch: true })
        .then(h => h || saved(PAGES[1]))
        .then(h => resolve(h || net.catch(() => fetch(e.request))), () => resolve(net.catch(() => fetch(e.request))));
    };
    const t = setTimeout(fallback, WAIT);
    net.then(r => { if (!done) { done = true; clearTimeout(t); resolve(r); } }, () => { clearTimeout(t); fallback(); });
  });
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const key = url.origin + url.pathname;
  if (PAGES.includes(key)) { e.respondWith(openPage(e)); return; }
  if (url.pathname.startsWith(new URL('./streams/', self.registration.scope).pathname)) return;   // the Streams page beside this app: not this app's business
  if (url.pathname.endsWith('/yt.html') || url.pathname.endsWith('/play.html')) return;   // the video player pages: always straight from the network
  // The engine is only refreshed together with the page (above), never on its own.
  if (key === CORE) { e.respondWith(saved(CORE).catch(() => null).then(hit => hit || fetch(e.request))); return; }
  // Anything else: the saved copy at once, refreshed in the background for next time.
  const net = fetch(e.request).then(async r => {
    if (r.ok) { const c = await caches.open(CACHE); await c.put(e.request, r.clone()); }
    return r;
  });
  e.waitUntil(net.catch(() => {}));
  e.respondWith(saved(e.request, { ignoreSearch: true }).catch(() => null).then(hit => hit || net));
});
