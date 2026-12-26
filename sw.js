// Fox Gear offline cache + run-mode router.
//
// Modes (stored in Cache Storage under MODE_KEY, set by the page's mode picker):
//   - offline (default): cache-first. The whole chain is precached in ASSETS;
//     navigations and static assets are served from cache, network only on miss.
//   - online: network-first. Fresh assets come from the host, cache is fallback.
//
// The page loads with a service worker that precaches every asset; the native
// stage fetches elfldr.elf with a raw GET, which is intercepted here too. The
// chain appends ?v=<timestamp> cache-busting, handled via ignoreSearch.

const CACHE = 'foxgear-v19';
const SCOPE_URL = new URL('./', self.location).href;
const SCOPE_PATH = new URL('./', self.location).pathname;
const INDEX_URL = new URL('index.html', self.location).href;
const AUTOLOAD_PATH = new URL('pldmgr-autoload', self.location).pathname;
const MODE_KEY = new URL('__foxgear_mode__', self.location).href;

const ASSETS = [
  './',
  './index.html',
  './offline.html',
  './cache.appcache',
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
  './src/firmware/offsets/14.40.js',
  './src/firmware/offsets/14.42.js',
  './src/firmware/calibration/14.00.js',
  './src/firmware/calibration/14.10.js',
  './src/firmware/calibration/14.20.js',
  './src/firmware/calibration/14.22.js',
  './src/firmware/calibration/14.23.js',
  './src/firmware/calibration/14.40.js',
  './src/firmware/calibration/14.42.js',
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

function asset_url(rel) {
  return new URL(rel, self.location).href;
}

async function get_mode() {
  try {
    const cache = await caches.open(CACHE);
    const res = await cache.match(MODE_KEY);
    if (!res) return 'offline';
    const mode = (await res.text()).trim();
    return mode === 'online' ? 'online' : 'offline';
  } catch (e) {
    return 'offline';
  }
}

async function set_mode(mode) {
  const cache = await caches.open(CACHE);
  await cache.put(MODE_KEY, new Response(mode === 'online' ? 'online' : 'offline'));
}

// Fill any missing ASSETS in the cache (cache-first: never re-downloads entries
// that are already cached). Returns a summary used by the page status pill.
async function ensure_precache() {
  const cache = await caches.open(CACHE);
  const missing = [];
  for (const rel of ASSETS) {
    const abs = asset_url(rel);
    if (!(await cache.match(abs))) missing.push(abs);
  }
  for (const abs of missing) {
    const resp = await fetch(new Request(abs, { cache: 'no-store' }));
    if (!resp || resp.status !== 200) {
      throw new Error(`HTTP ${resp ? resp.status : 'error'} for ${abs}`);
    }
    await cache.put(abs, resp.clone());
  }
  const still = [];
  for (const rel of ASSETS) {
    if (!(await cache.match(asset_url(rel)))) still.push(rel);
  }
  return {
    ok: still.length === 0,
    total: ASSETS.length,
    cached: ASSETS.length - still.length,
    missing: still,
  };
}

self.addEventListener('install', (event) => {
  // Fill as many assets as possible and still activate: a single transient
  // failure must not leave offline mode permanently unavailable. The page's
  // OFFLINE mode runs PRECACHE to fill whatever is still missing.
  event.waitUntil(
    ensure_precache()
      .catch(() => null)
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

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];
  const respond = (payload) => {
    try { if (port) port.postMessage(payload); } catch (e) {}
  };
  if (data.type === 'SET_MODE') {
    const mode = data.mode === 'online' ? 'online' : 'offline';
    event.waitUntil(
      set_mode(mode)
        .then(() => respond({ ok: true, mode }))
        .catch((e) => respond({ ok: false, error: String(e) }))
    );
  } else if (data.type === 'PRECACHE') {
    event.waitUntil(
      ensure_precache()
        .then(respond)
        .catch((e) => respond({ ok: false, error: String(e) }))
    );
  } else if (data.type === 'RECACHE') {
    // Full re-cache: drop the cache (including any partial/poisoned entries),
    // restore the run mode, and download every asset again from the host.
    const mode = data.mode === 'online' ? 'online' : 'offline';
    event.waitUntil(
      caches.keys()
        .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
        .then(() => set_mode(mode))
        .then(() => ensure_precache())
        .then(respond)
        .catch((e) => respond({ ok: false, error: String(e) }))
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Beacons are POST, and the autoload relay must always hit the live host.
  if (req.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname === AUTOLOAD_PATH) return;

  event.respondWith((async () => {
    const mode = await get_mode();

    // Navigations: redirect any non-root path to the site root (the User's
    // Guide asks for /document/<lang>/ps5/), then serve the shell. Redirecting
    // to root keeps the chain's relative src/... paths resolving correctly
    // (including the /foxgearjb/ scope on GitHub Pages).
    if (req.mode === 'navigate') {
      const path = new URL(req.url).pathname;
      // The split has three navigable pages: the selector (index.html / root),
      // online.html (always fresh) and offline.html (cache-first). Redirect
      // anything else to the selector so relative src/... paths keep resolving.
      const isRoot = (path === SCOPE_PATH || path === SCOPE_PATH + 'index.html');
      const isOnline = (path === SCOPE_PATH + 'online.html');
      const isOffline = (path === SCOPE_PATH + 'offline.html');
      if (!isRoot && !isOnline && !isOffline) {
        return Response.redirect(SCOPE_URL, 302);
      }
      // Cache under the actual page URL (root uses the canonical index URL).
      const pageKey = isRoot ? INDEX_URL : new URL(req.url).href;
      // online.html always goes to the network; the selector does too in online
      // mode. offline.html (and the selector in offline mode) is cache-first.
      const networkFirst = isOnline || (isRoot && mode === 'online');
      if (networkFirst) {
        try {
          const resp = await fetch(req);
          if (resp && resp.status === 200) {
            const copy = resp.clone();
            caches.open(CACHE).then((cache) => cache.put(pageKey, copy));
          }
          return resp;
        } catch (e) {
          const hit = await caches.match(pageKey);
          return hit || Response.error();
        }
      }
      const hit = await caches.match(pageKey);
      if (hit) return hit;
      try {
        const resp = await fetch(req);
        if (resp && resp.status === 200) {
          const copy = resp.clone();
          caches.open(CACHE).then((cache) => cache.put(pageKey, copy));
        }
        return resp;
      } catch (e) {
        return Response.error();
      }
    }

    if (mode === 'online') {
      try {
        const resp = await fetch(req);
        if (resp && resp.status === 200) {
          const copy = resp.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return resp;
      } catch (e) {
        const hit = await caches.match(req, { ignoreSearch: true });
        return hit || Response.error();
      }
    }

    // Offline mode: cache-first, ignoring the ?v= cache-busting query.
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const resp = await fetch(req);
      if (resp && resp.status === 200) {
        const copy = resp.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy));
      }
      return resp;
    } catch (e) {
      const fallback = await caches.match(req, { ignoreSearch: true });
      return fallback || Response.error();
    }
  })());
});
