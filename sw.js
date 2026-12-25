// Fox Gear offline cache.
//
// On the first (online) load this service worker precaches the whole chain —
// the HTML/CSS/logo, every src/*.js, and the ELF payloads the native stage
// fetches — then serves them from cache on later loads, so the PS5 can run the
// jailbreak without the host being reachable.
//
// Two things it specifically handles:
//   1. The chain loads scripts with ?v=<timestamp> cache-busting; the fetch
//      handler matches with ignoreSearch so a cached copy is reused regardless
//      of the query string.
//   2. The native stage fetches elfldr.elf with a raw synchronous XHR; that is
//      a normal GET, so it is served from cache too.
//
// Bump CACHE when the site changes to force a re-cache.

const CACHE = 'foxgear-v3';
const SCOPE_URL = new URL('./', self.location).href;
const SCOPE_PATH = new URL('./', self.location).pathname;
const INDEX_URL = new URL('index.html', self.location).href;
const AUTOLOAD_PATH = new URL('pldmgr-autoload', self.location).pathname;

const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './logo.jpeg',
  './elfldr.elf',
  './pldmgr.elf',
  './src/main.js',
  './src/core.js',
  './src/firmware/supported.js',
  './src/firmware/impl.js',
  './src/firmware/offsets/14.00.js',
  './src/firmware/offsets/14.10.js',
  './src/firmware/offsets/14.20.js',
  './src/firmware/offsets/14.22.js',
  './src/firmware/offsets/14.23.js',
  './src/firmware/calibration/14.00.js',
  './src/firmware/calibration/14.10.js',
  './src/firmware/calibration/14.20.js',
  './src/firmware/calibration/14.22.js',
  './src/firmware/calibration/14.23.js',
  './src/webkit/arw.js',
  './src/webkit/fontranges-entry.js',
  './src/native/boot.fast.js',
  './src/native/boot.original.js',
  './src/native/boot.js',
  './src/native/rop.js',
  './src/native/call.js',
  './src/native/arena.js',
  './src/userland.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Beacons are POST, and the autoload relay must always hit the live host.
  if (req.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname === AUTOLOAD_PATH) return;

  // Navigations: redirect any non-root path to the site root (the User's Guide
  // asks for /document/<lang>/ps5/), then serve the cached shell. Redirecting
  // to the root is required so the chain's relative src/... paths resolve from
  // the site root (or the /foxgearjb/ scope on GitHub Pages).
  if (req.mode === 'navigate') {
    const path = new URL(req.url).pathname;
    if (path !== SCOPE_PATH && path !== SCOPE_PATH + 'index.html') {
      event.respondWith(
        Promise.resolve(Response.redirect(SCOPE_URL, 302))
      );
      return;
    }
    event.respondWith(
      caches.match(INDEX_URL).then((hit) => hit || fetch(req))
    );
    return;
  }

  // Static assets: cache-first, ignoring the ?v= cache-busting query.
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      return fetch(req)
        .then((resp) => {
          if (resp && resp.status === 200) {
            const copy = resp.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return resp;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }));
    })
  );
});
