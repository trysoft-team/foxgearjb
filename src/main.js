//#region Errors
// Host-side console capture: buffer #console lines during the exploit and POST
// them only after the run finishes, so telemetry cannot disturb heap/GPU timing.
// ?probes=0 disables capture; ?probes=1 additionally enables full probe telemetry
// (which must be set before src/webkit/arw.js loads).
if (/[?&]probes=1\b/.test(window.location.search)) window.PROBE_SEND = true;
const CONSOLE_CAPTURE = !/[?&]probes=0\b/.test(window.location.search);
const CONSOLE_RUN_ID = Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
const console_lines = [];

function install_console_capture() {
  const orig = logger.log;
  logger.log = function (prefix, msg) {
    orig.call(this, prefix, msg);
    if (CONSOLE_CAPTURE) {
      console_lines.push(`${prefix} ${String(msg)}`.replace(/[\r\n]+/g, ' ').slice(0, 400));
    }
  };
}

function flush_console_capture() {
  if (!CONSOLE_CAPTURE || console_lines.length === 0) return;
  const lines = console_lines.splice(0);
  if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return;
  for (const line of lines) {
    try {
      navigator.sendBeacon(`/beacon/LOG?rid=${encodeURIComponent(CONSOLE_RUN_ID)}`, line);
    } catch (ignore_beacon) {}
  }
}

window.addEventListener('pagehide', flush_console_capture);

window.onerror = function (message, source, line, column, error) {
  let msg = message;

  if (error && error.stack) {
    msg += `\n${error.stack}`;
  } else {
    msg += `\n@${source}:${line}:${column}`;
  }

  logger.error(msg);
  flush_console_capture();
  return true;
};

window.onunhandledrejection = function (event) {
  const err = event.reason;

  let msg = err && err.message ? err.message : String(err);

  if (err && err.stack) {
    msg += `\n${err.stack}`;
  }

  logger.error(msg);
  flush_console_capture();
};
//#endregion

//#region Loader
const LOAD_TIMEOUT_MS = 15000;
const CACHE_TAG = String(Date.now());

function load_script(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout loading script: ${src}`));
    }, LOAD_TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
      script.remove();
    }

    // On a page that actually carries the AppCache manifest (offline.html) skip
    // the cache-busting query so scripts resolve to the exact cached entries. On
    // a no-manifest page (online.html / the start selector) always cache-bust so
    // scripts load fresh from the host instead of a stale AppCache left behind by
    // an earlier offline visit — this is what keeps online mode truly online.
    const manifest_present = !!(document.documentElement && document.documentElement.getAttribute('manifest'));
    script.src = (src.includes('?') || manifest_present) ? src : `${src}?v=${CACHE_TAG}`;
    script.onload = () => {
      cleanup();
      resolve();
    };
    script.onerror = () => {
      cleanup();
      reject(new Error(`Failed to load script: ${src}`));
    };

    document.head.appendChild(script);
  });
}
//#endregion

//#region Offline cache status + run-mode gate
// Visible CACHE / ONLINE-OFFLINE pills and an ONLINE/OFFLINE mode picker. The
// exploit waits for the user's choice, then:
//   online  -> network-first (fresh assets from the host)
//   offline -> cache-first: reuse an existing complete cache, otherwise cache
//              the whole site into browser Cache Storage first, then run.
// pldmgr.elf is cached so Payload Manager can auto-run while truly offline (no
// host): the native-loopback upload streams these cached bytes to elfldr. When
// the host is reachable (online, or offline while the Mac still serves) the
// /pldmgr-autoload relay is used instead and these bytes are not needed, but
// caching them is what makes the host-gone case work. elfldr.elf is likewise
// cached — the native boot stage fetches it with a synchronous XHR offline.
const CACHE_REQUIRED = [
  'index.html', 'styles.css', 'logo.jpeg', 'elfldr.elf', 'pldmgr.elf',
  'src/core.js', 'src/firmware/supported.js', 'src/webkit/arw.js',
  'src/webkit/fontranges-entry.js', 'src/native/boot.fast.js',
  'src/native/rop.js', 'src/native/call.js', 'src/native/arena.js', 'src/userland.js',
];
const CACHE_MODE_KEY = 'foxgear_run_mode';

// The mode gate runs before core.js loads. Show its log lines in #console
// immediately (so failures are visible on the PS5 before the exploit starts),
// queue them once for beacon capture, and avoid re-rendering them in flush.
const cache_log_queue = [];
function cache_dom_log(prefix, msg) {
  try {
    const el = document.getElementById('console');
    if (!el) return false;
    const line = `${prefix} ${String(msg).replace(/\n/g, `\n${prefix} `)}\n`;
    if (prefix === '[-]') {
      const span = document.createElement('span');
      span.className = 'log-err';
      span.textContent = line;
      el.appendChild(span);
    } else {
      el.append(line);
    }
    return true;
  } catch (e) {
    return false;
  }
}
function cache_log(prefix, msg) {
  if (typeof logger !== 'undefined' && logger && logger.console) {
    logger.log(prefix, msg);
    return;
  }
  const shown = cache_dom_log(prefix, msg);
  let beaconed = false;
  if (shown && CONSOLE_CAPTURE) {
    // Cache failures happen before the mode picker resolves, so send them to
    // the host beacon log immediately instead of waiting for the exploit run.
    console_lines.push(`${prefix} ${String(msg)}`.replace(/[\r\n]+/g, ' ').slice(0, 400));
    flush_console_capture();
    beaconed = true;
  }
  cache_log_queue.push({ prefix, msg, shown, beaconed });
}
function flush_cache_log() {
  try {
    while (cache_log_queue.length) {
      const entry = cache_log_queue.shift();
      if (entry.shown) {
        // Already rendered directly; only feed the beacon capture buffer if it
        // was not already beaconed above.
        if (CONSOLE_CAPTURE && !entry.beaconed) {
          console_lines.push(`${entry.prefix} ${String(entry.msg)}`.replace(/[\r\n]+/g, ' ').slice(0, 400));
        }
        continue;
      }
      logger.log(entry.prefix, entry.msg);
    }
  } catch (ignore) {}
}

function sw_supported() {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof caches !== 'undefined';
}

// PS5's WebKit has no Service Worker / Cache Storage, but it does support the
// legacy HTML5 AppCache (manifest="cache.appcache"). That is the offline path
// used by ps5-webkit-autoloader and works on the console.
function appcache_supported() {
  try {
    return typeof window !== 'undefined' && !!window.applicationCache &&
      typeof window.applicationCache.addEventListener === 'function';
  } catch (e) {
    return false;
  }
}

function offline_supported() {
  return sw_supported() || appcache_supported();
}

// AppCache status constants (HTML spec): UNCACHED 0, IDLE 1, CHECKING 2,
// DOWNLOADING 3, UPDATEREADY 4, OBSOLETE 5. IDLE/UPDATEREADY mean the manifest
// has been checked and the cache is complete.
function appcache_status_ready(cache) {
  try {
    const s = cache.status;
    return s === 1 || s === 4;
  } catch (e) {
    return false;
  }
}

function set_cache_state(state, text) {
  try {
    const el = document.getElementById('cache-status');
    if (el) {
      el.dataset.state = state;
      el.textContent = text;
    }
    const btn = document.getElementById('recache-btn');
    if (btn) btn.classList.toggle('needs-recache', state === 'error');
  } catch (ignore) {}
}

let recache_busy = false;
function set_recache_busy(busy) {
  try {
    const btn = document.getElementById('recache-btn');
    if (!btn) return;
    btn.disabled = !!busy;
    btn.classList.toggle('is-busy', !!busy);
    btn.textContent = busy ? '\u21BB RECACHING\u2026' : '\u21BB RE-CACHE';
  } catch (ignore) {}
}
function init_recache_button() {
  try {
    const btn = document.getElementById('recache-btn');
    if (!btn) return;
    btn.addEventListener('click', () => { force_recache(); });
  } catch (ignore) {}
}

// Wait for a user-triggered applicationCache.update() to finish. Unlike
// wait_for_appcache(), this does NOT short-circuit on an already-ready cache:
// the update check needs to run so changed entries are re-downloaded (and a
// previous error/obsolete state can clear).
function recache_appcache() {
  return new Promise((resolve) => {
    let cache;
    try { cache = window.applicationCache; } catch (e) { resolve({ ok: false, reason: 'no-appcache' }); return; }
    if (!cache) { resolve({ ok: false, reason: 'no-appcache' }); return; }

    let done = false;
    let downloading = false;
    let timer = null;
    const listeners = [];
    const on = (name, fn) => { try { cache.addEventListener(name, fn, false); listeners.push([name, fn]); } catch (e) {} };
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      for (const [name, fn] of listeners) {
        try { cache.removeEventListener(name, fn, false); } catch (e) {}
      }
      resolve(result);
    };
    const swapIfNeeded = () => {
      try { if (cache.status === cache.UPDATEREADY) cache.swapCache(); } catch (e) {}
    };
    const mark_ready = (reason) => { swapIfNeeded(); finish({ ok: true, reason }); };

    on('checking', () => { set_cache_state('caching', 'CACHE: CHECKING\u2026'); });
    on('downloading', () => { downloading = true; set_cache_state('caching', 'CACHE: RECACHING\u2026'); });
    on('progress', (ev) => {
      try {
        if (ev && ev.total > 0) {
          set_cache_state('caching', `CACHE: ${Math.min(99, Math.round(ev.loaded * 100 / ev.total))}%`);
        }
      } catch (e) {}
    });
    on('cached', () => mark_ready('cached'));
    on('noupdate', () => mark_ready('noupdate'));
    on('updateready', () => mark_ready('updateready'));
    on('error', () => finish({ ok: false, reason: downloading ? 'download-failed' : 'manifest-check-failed' }));
    on('obsolete', () => finish({ ok: false, reason: 'obsolete', reload: true }));
    timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), 90000);

    let status = -1;
    try { status = cache.status; } catch (e) {}
    if (status === 5) {
      // OBSOLETE caches cannot be updated in place; a reload starts fresh.
      finish({ ok: false, reason: 'obsolete', reload: true });
      return;
    }
    try {
      if (status === 2 || status === 3) { try { cache.abort(); } catch (e) {} downloading = false; }
      cache.update();
    } catch (e) {
      finish({ ok: false, reason: 'update-exception' });
    }
  });
}

async function force_recache() {
  if (recache_busy) return;
  recache_busy = true;
  set_recache_busy(true);
  try {
    cache_log('[+]', 'Recache: clearing and re-downloading the offline cache\u2026');
    set_status('Recaching\u2026');

    if (sw_supported()) {
      set_cache_state('caching', 'CACHE: RECACHING\u2026');
      let mode = 'offline';
      try { if (window.localStorage.getItem(CACHE_MODE_KEY) === 'online') mode = 'online'; } catch (e) {}
      const worker = await get_ready_worker(8000);
      let result = null;
      if (worker) {
        result = await sw_request(worker, { type: 'RECACHE', mode }, 120000);
        if (result && result.ok === false && result.error) {
          cache_log('[!]', `Recache: service worker error (${result.error}).`);
        }
      }
      if (!result || !result.ok) {
        // Fallback: clear Cache Storage from the page, then ask the worker to refill.
        try {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        } catch (e) {}
        if (worker) result = await sw_request(worker, { type: 'RECACHE', mode }, 120000);
      }
      if (result && result.ok) {
        appcache_failed = false;
        set_cache_state('ready', 'CACHE: READY');
        cache_log('[+]', `Recache: \u2713 cached ${result.cached}/${result.total} assets.`);
        set_status('Cache ready');
        return;
      }
      appcache_failed = true;
      set_cache_state('error', 'CACHE: FAILED');
      cache_log('[!]', 'Recache: failed to cache every asset \u2014 check the connection and press RE-CACHE again.');
      set_status('Cache failed');
      return;
    }

    if (appcache_supported()) {
      appcache_failed = false;
      if (!document.documentElement.getAttribute('manifest')) {
        try { document.documentElement.setAttribute('manifest', 'cache.appcache'); } catch (e) {}
        set_cache_state('caching', 'CACHE: RECACHING\u2026');
        cache_log('[+]', 'Recache: manifest attribute restored \u2014 reloading page\u2026');
        setTimeout(() => window.location.reload(), 400);
        return;
      }
      set_cache_state('caching', 'CACHE: RECACHING\u2026');
      const result = await recache_appcache();
      if (result.ok) {
        appcache_failed = false;
        set_cache_state('ready', 'CACHE: READY');
        cache_log('[+]', `Recache: \u2713 AppCache ready (${result.reason}).`);
        set_status('Cache ready');
        return;
      }
      const reason = result.reason || 'unknown';
      if (result.reload || reason === 'obsolete') {
        set_cache_state('caching', 'CACHE: RELOADING\u2026');
        cache_log('[+]', 'Recache: AppCache was obsolete \u2014 reloading page to start a fresh cache\u2026');
        setTimeout(() => window.location.reload(), 500);
        return;
      }
      appcache_failed = true;
      set_cache_state('error', reason === 'timeout' ? 'CACHE: TIMEOUT' : 'CACHE: FAILED');
      cache_log('[!]', `Recache: AppCache failed (${reason}) \u2014 check the host and press RE-CACHE again.`);
      set_status(reason === 'timeout' ? 'Cache timeout' : 'Cache failed');
      return;
    }

    set_cache_state('unsupported', 'CACHE: N/A');
    cache_log('[!]', 'Recache: offline caching is not supported by this browser.');
  } catch (e) {
    appcache_failed = true;
    set_cache_state('error', 'CACHE: FAILED');
    cache_log('[!]', `Recache failed (${e && e.message ? e.message : e}).`);
    set_status('Cache failed');
  } finally {
    recache_busy = false;
    set_recache_busy(false);
  }
}

function update_net_state() {
  try {
    const el = document.getElementById('net-status');
    if (!el) return;
    const online = typeof navigator === 'undefined' || navigator.onLine !== false;
    el.dataset.state = online ? 'online' : 'offline';
    el.textContent = online ? 'ONLINE' : 'OFFLINE';
  } catch (ignore) {}
}

async function missing_cached_assets() {
  const hits = await Promise.all(CACHE_REQUIRED.map((u) => {
    try {
      return caches.match(new URL(u, window.location.href).href, { ignoreSearch: true }).catch(() => null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }));
  return CACHE_REQUIRED.filter((u, i) => !hits[i]);
}

let appcache_failed = false;
function appcache_pill() {
  if (appcache_failed) { set_cache_state('error', 'CACHE: FAILED'); return; }
  try {
    const cache = window.applicationCache;
    const s = cache.status;
    if (appcache_status_ready(cache)) set_cache_state('ready', 'CACHE: READY');
    else if (s === 2 || s === 3) set_cache_state('caching', 'CACHE: CACHING…');
    else if (s === 5) set_cache_state('empty', 'CACHE: OBSOLETE');
    else set_cache_state('empty', 'CACHE: EMPTY');
  } catch (e) {
    set_cache_state('error', 'CACHE: FAILED');
  }
}

async function refresh_cache_pill() {
  if (sw_supported()) {
    try {
      const missing = await missing_cached_assets();
      if (missing.length === 0) set_cache_state('ready', 'CACHE: READY');
      else if (missing.length === CACHE_REQUIRED.length) set_cache_state('empty', 'CACHE: EMPTY');
      else set_cache_state('empty', `CACHE: ${missing.length} MISSING`);
    } catch (e) {
      set_cache_state('error', 'CACHE: FAILED');
    }
    return;
  }
  if (appcache_supported()) {
    appcache_pill();
    return;
  }
  set_cache_state('unsupported', 'CACHE: N/A');
}

function init_cache_status() {
  update_net_state();
  try {
    window.addEventListener('online', update_net_state);
    window.addEventListener('offline', update_net_state);
  } catch (ignore) {}
  if (sw_supported()) {
    set_cache_state('checking', 'CACHE: CHECKING…');
    return;
  }
  if (appcache_supported()) {
    const cache = window.applicationCache;
    const on = (name, fn) => { try { cache.addEventListener(name, fn, false); } catch (e) {} };
    on('checking', () => { appcache_failed = false; set_cache_state('caching', 'CACHE: CHECKING…'); });
    on('downloading', () => { appcache_failed = false; set_cache_state('caching', 'CACHE: CACHING…'); });
    on('progress', (ev) => {
      try {
        if (ev && ev.total > 0) {
          set_cache_state('caching', `CACHE: ${Math.min(99, Math.round(ev.loaded * 100 / ev.total))}%`);
        }
      } catch (e) {}
    });
    on('cached', () => { appcache_failed = false; set_cache_state('ready', 'CACHE: READY'); });
    on('noupdate', () => {
      appcache_failed = false;
      set_cache_state('ready', 'CACHE: READY');
      try { window.sessionStorage.removeItem('foxgear_appcache_reloaded'); } catch (e) {}
    });
    on('updateready', () => {
      appcache_failed = false;
      try { if (cache.status === cache.UPDATEREADY) cache.swapCache(); } catch (e) {}
      set_cache_state('ready', 'CACHE: READY');
      // The active AppCache was just replaced, but this document is still the
      // old HTML. Reload once so the freshly cached page/scripts/button appear.
      try {
        if (!window.sessionStorage.getItem('foxgear_appcache_reloaded')) {
          window.sessionStorage.setItem('foxgear_appcache_reloaded', '1');
          setTimeout(() => window.location.reload(), 300);
        }
      } catch (e) {}
    });
    on('error', () => { appcache_failed = true; set_cache_state('error', 'CACHE: FAILED'); });
    on('obsolete', () => { appcache_failed = true; set_cache_state('empty', 'CACHE: OBSOLETE'); });
    appcache_pill();
    return;
  }
  set_cache_state('unsupported', 'CACHE: N/A');
}

function delay_value(ms) {
  return new Promise((resolve) => setTimeout(() => resolve(null), ms));
}

function sw_request(worker, msg, timeoutMs) {
  return new Promise((resolve) => {
    if (!worker) { resolve(null); return; }
    let timer = null;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      const channel = new MessageChannel();
      timer = setTimeout(() => finish(null), timeoutMs);
      channel.port1.onmessage = (event) => finish(event.data);
      worker.postMessage(msg, [channel.port2]);
    } catch (e) {
      finish(null);
    }
  });
}

async function get_ready_worker(timeoutMs) {
  if (!sw_supported()) return null;
  const reg = await Promise.race([
    window.__sw_registration || navigator.serviceWorker.register('sw.js').catch(() => null),
    delay_value(timeoutMs || 8000),
  ]);
  if (!reg) return null;
  const ready = await Promise.race([
    navigator.serviceWorker.ready,
    delay_value(Math.max(timeoutMs || 8000, 5000)),
  ]);
  if (!ready) return null;
  return navigator.serviceWorker.controller || ready.active || null;
}

function set_mode_ui(mode, locked) {
  for (const m of ['online', 'offline']) {
    const btn = document.getElementById('mode-' + m);
    if (!btn) continue;
    const on = m === mode;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.disabled = !!locked || (m === 'offline' && !offline_supported());
  }
}

function choose_run_mode(force_prompt) {
  return new Promise((resolve) => {
    const params = new URLSearchParams(window.location.search);
    const is_retry = params.has('retry');
    let saved = null;
    try { saved = window.localStorage.getItem(CACHE_MODE_KEY); } catch (e) {}
    if (saved !== 'online' && saved !== 'offline') saved = null;

    const lab = document.getElementById('progress-label');
    const onlineBtn = document.getElementById('mode-online');
    const offlineBtn = document.getElementById('mode-offline');

    const finish = (mode) => {
      try { window.localStorage.setItem(CACHE_MODE_KEY, mode); } catch (e) {}
      set_mode_ui(mode, true);
      if (lab) lab.textContent = mode === 'online' ? 'Mode: online' : 'Mode: offline';
      resolve(mode);
    };

    // A split online.html / offline.html page forces its mode via
    // window.FOXGEAR_MODE, so the in-page picker is skipped entirely. This keeps
    // the AppCache manifest off the online page while both pages reuse one chain.
    let forced_mode = null;
    try {
      if (window.FOXGEAR_MODE === 'online' || window.FOXGEAR_MODE === 'offline') forced_mode = window.FOXGEAR_MODE;
    } catch (e) {}
    if (forced_mode) { finish(forced_mode); return; }

    // Auto-retry reloads reuse the previously chosen mode without asking again.
    if (!force_prompt && is_retry && saved) {
      finish(saved);
      return;
    }

    set_mode_ui(saved, false);
    if (lab) lab.textContent = 'Choose run mode';
    set_status('Select mode');

    const onOnline = () => { cleanup(); finish('online'); };
    const onOffline = () => { cleanup(); finish('offline'); };
    function cleanup() {
      if (onlineBtn) onlineBtn.removeEventListener('click', onOnline);
      if (offlineBtn) offlineBtn.removeEventListener('click', onOffline);
    }
    if (onlineBtn) onlineBtn.addEventListener('click', onOnline);
    if (offlineBtn) offlineBtn.addEventListener('click', onOffline);
  });
}

async function prepare_online_mode() {
  cache_log('[+]', 'Mode: online — loading fresh assets from the host…');
  set_status('Mode: online');
  if (sw_supported()) {
    try {
      const worker = await get_ready_worker(8000);
      if (worker) await sw_request(worker, { type: 'SET_MODE', mode: 'online' }, 2500);
    } catch (e) {}
    await refresh_cache_pill();
  } else if (appcache_supported()) {
    cache_log('[+]', 'Cache: using browser AppCache (service workers unavailable).');
    await refresh_cache_pill();
  } else {
    set_cache_state('unsupported', 'CACHE: N/A');
  }
  return true;
}

// Wait for the legacy AppCache manifest to finish downloading (PS5 path).
function wait_for_appcache() {
  return new Promise((resolve) => {
    let cache;
    try { cache = window.applicationCache; } catch (e) { resolve({ ok: false, reason: 'no-appcache' }); return; }
    if (!cache) { resolve({ ok: false, reason: 'no-appcache' }); return; }

    const attr = document.documentElement.getAttribute('manifest');
    if (!attr) {
      try { document.documentElement.setAttribute('manifest', 'cache.appcache'); } catch (e) {}
      resolve({ ok: false, reason: 'no-manifest-attribute' });
      return;
    }

    let done = false;
    let downloading = false;
    let poll = null;
    let timer = null;
    const listeners = [];
    const on = (name, fn) => { try { cache.addEventListener(name, fn, false); listeners.push([name, fn]); } catch (e) {} };
    const finish = (result) => {
      if (done) return;
      done = true;
      if (poll) clearInterval(poll);
      if (timer) clearTimeout(timer);
      for (const [name, fn] of listeners) {
        try { cache.removeEventListener(name, fn, false); } catch (e) {}
      }
      resolve(result);
    };
    const swapIfNeeded = () => {
      try { if (cache.status === cache.UPDATEREADY) cache.swapCache(); } catch (e) {}
    };
    const mark_ready = (reason) => { swapIfNeeded(); finish({ ok: true, reason }); };

    on('downloading', () => { downloading = true; });
    on('cached', () => mark_ready('cached'));
    on('noupdate', () => mark_ready('noupdate'));
    on('updateready', () => mark_ready('updateready'));
    on('error', () => finish({
      ok: false,
      reason: downloading ? 'download-failed' : 'manifest-check-failed',
    }));
    on('obsolete', () => finish({ ok: false, reason: 'obsolete' }));

    // Already complete (e.g. the page was cached on an earlier visit).
    if (appcache_status_ready(cache)) { mark_ready('already-cached'); return; }

    // Also poll the status in case the relevant event fired before listeners
    // were attached (main.js is injected at the end of <body>).
    let ticks = 0;
    poll = setInterval(() => {
      ticks++;
      try {
        if (appcache_status_ready(cache)) { mark_ready('polled-ready'); return; }
        if (cache.status === 2 || cache.status === 3) downloading = true;
        else if (cache.status === 4) { mark_ready('polled-updateready'); return; }
      } catch (e) {}
      if (ticks > 240) finish({ ok: false, reason: 'timeout' });
    }, 500);
    timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), 120000);
  });
}

async function prepare_offline_appcache() {
  try {
    const cache = window.applicationCache;
    const had_complete = !appcache_failed && appcache_status_ready(cache);
    if (had_complete) {
      set_cache_state('ready', 'CACHE: READY');
      cache_log('[+]', 'Cache: existing AppCache copy found — running from cache.');
      set_status('Mode: offline');
      return true;
    }
    cache_log('[+]', 'Mode: offline — caching site to browser AppCache…');
    set_cache_state('caching', 'CACHE: CACHING…');
    set_status('Caching site…');

    if (!document.documentElement.getAttribute('manifest')) {
      set_cache_state('error', 'CACHE: NO MANIFEST');
      cache_log('[!]', 'Cache: page has no manifest attribute — AppCache cannot start.');
      set_status('Cache failed');
      return false;
    }

    const result = await wait_for_appcache();
    if (result.ok) {
      appcache_failed = false;
      set_cache_state('ready', 'CACHE: READY');
      cache_log('[+]', `✓ Cache: site cached in AppCache (${result.reason}) — running offline jailbreak.`);
      set_status('Mode: offline');
      return true;
    }

    appcache_failed = true;
    const reason = result.reason || 'unknown';
    set_cache_state('error', 'CACHE: ' + (reason === 'timeout' ? 'TIMEOUT' : 'FAILED'));
    const hints = {
      'no-appcache': 'AppCache is not available in this browser.',
      'no-manifest-attribute': 'the page is missing manifest="cache.appcache".',
      'download-failed': 'downloading the cached files failed.',
      'manifest-check-failed': 'the manifest could not be checked.',
      'obsolete': 'the manifest was superseded — reload the page to retry.',
      'timeout': 'timed out waiting for the cache to finish.',
    };
    cache_log('[!]', `Cache: AppCache failed (${reason}): ${hints[reason] || 'unknown error'}.`);
    set_status(reason === 'timeout' ? 'Cache timeout' : 'Cache failed');
    return false;
  } catch (e) {
    set_cache_state('error', 'CACHE: FAILED');
    cache_log('[!]', `Cache: AppCache setup failed (${e && e.message ? e.message : e}).`);
    set_status('Cache failed');
    return false;
  }
}

async function prepare_offline_mode() {
  if (!offline_supported()) {
    set_cache_state('unsupported', 'CACHE: N/A');
    cache_log('[!]', 'Cache: offline storage is not supported — offline mode unavailable.');
    set_status('Offline unavailable');
    return false;
  }
  // PS5: no Service Worker/Cache Storage, but AppCache works.
  if (!sw_supported() && appcache_supported()) return prepare_offline_appcache();
  const timeout = delay_value;
  try {
    // If a complete cache already exists, just run the jailbreak from it.
    const had_complete = (await missing_cached_assets()).length === 0;
    if (had_complete) {
      set_cache_state('ready', 'CACHE: READY');
      cache_log('[+]', 'Cache: existing offline copy found — running from cache.');
      set_status('Mode: offline');
    } else {
      set_cache_state('caching', 'CACHE: CACHING…');
      cache_log('[+]', 'Mode: offline — caching site to browser storage…');
      set_status('Caching site…');
    }

    const reg = await Promise.race([
      window.__sw_registration || navigator.serviceWorker.register('sw.js').catch(() => null),
      timeout(8000),
    ]);
    if (!reg) {
      set_cache_state('unsupported', 'CACHE: UNAVAILABLE');
      cache_log('[!]', 'Cache: service worker registration failed — cannot run offline.');
      set_status('Offline unavailable');
      return false;
    }

    const ready = await Promise.race([navigator.serviceWorker.ready, timeout(30000)]);
    if (!ready) {
      set_cache_state('error', 'CACHE: TIMEOUT');
      cache_log('[!]', 'Cache: timed out waiting for offline cache.');
      set_status('Offline timeout');
      return false;
    }

    if (!navigator.serviceWorker.controller) {
      await Promise.race([
        new Promise((resolve) => {
          try {
            navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
          } catch (e) {
            resolve();
          }
        }),
        timeout(3000),
      ]);
    }

    const worker = navigator.serviceWorker.controller || ready.active || null;
    if (worker) await sw_request(worker, { type: 'SET_MODE', mode: 'offline' }, 2000);

    let missing = await missing_cached_assets();
    if (missing.length > 0) {
      if (!had_complete) {
        set_cache_state('caching', 'CACHE: CACHING…');
        set_status('Caching site…');
      }
      const result = worker ? await sw_request(worker, { type: 'PRECACHE' }, 60000) : null;
      missing = await missing_cached_assets();
      if (missing.length > 0 && result && result.error) {
        cache_log('[!]', `Cache: precache error (${result.error}).`);
      }
    }

    if (missing.length === 0) {
      set_cache_state('ready', 'CACHE: READY');
      if (!had_complete) {
        cache_log('[+]', `✓ Cache: site cached (${CACHE_REQUIRED.length}/${CACHE_REQUIRED.length}) — running offline jailbreak.`);
      }
      set_status('Mode: offline');
      return true;
    }

    set_cache_state('error', `CACHE: ${missing.length} MISSING`);
    cache_log('[!]', `Cache: could not cache ${missing.length} asset(s) (${missing.slice(0, 3).join(', ')}).`);
    set_status('Cache failed');
    return false;
  } catch (e) {
    set_cache_state('error', 'CACHE: FAILED');
    cache_log('[!]', `Cache: offline setup failed (${e && e.message ? e.message : e}).`);
    set_status('Cache failed');
    return false;
  }
}
//#endregion

//#region Bootstrap
async function main() {
  init_cache_status();
  init_recache_button();
  await refresh_cache_pill();
  cache_log('[+]', `Cache APIs: sw=${sw_supported()} appcache=${appcache_supported()} idb=${typeof indexedDB !== 'undefined'} ls=${typeof localStorage !== 'undefined'}`);

  // Wait for the user to choose how this run loads: online (fresh from the
  // host) or offline (existing cache, otherwise cache the site first).
  let mode = null;
  let first_attempt = true;
  while (!mode) {
    const chosen = await choose_run_mode(!first_attempt);
    first_attempt = false;
    let ok = false;
    if (chosen === 'online') ok = await prepare_online_mode();
    else ok = await prepare_offline_mode();
    if (ok) {
      mode = chosen;
      break;
    }
    cache_log('[!]', chosen === 'offline'
      ? 'Cache: offline mode is unavailable — pick ONLINE or try again.'
      : 'Online mode could not be prepared — pick a mode.');
  }
  cache_log('[+]', `Run mode: ${mode.toUpperCase()}.`);

  await load_script('src/core.js');
  logger.init();
  install_console_capture();
  flush_cache_log();

  version.init();

  await load_script('src/firmware/supported.js');

  if (version.console !== 5) throw new Error(`Unsupported console ${version.console}`);

  // Autodetect firmware, show it under the brand, and gate on the supported list.
  const fw_supported =
    typeof SUPPORTED_FIRMWARES !== 'undefined' && SUPPORTED_FIRMWARES.indexOf(FW_VERSION) !== -1;
  show_firmware(FW_VERSION, fw_supported);

  if (!fw_supported) {
    const list =
      typeof SUPPORTED_FIRMWARES !== 'undefined' ? SUPPORTED_FIRMWARES.join(', ') : '(none)';
    logger.info(`Firmware ${FW_VERSION} is not supported by Fox Gear.`);
    logger.info(`Supported firmwares: ${list}.`);
    set_status('Unsupported firmware');
    return;
  }

  logger.info(`Detected PS5 firmware ${FW_VERSION} — supported.`);

  await load_script(`src/firmware/offsets/${FW_VERSION}.js`);
  if (typeof OFFSETS === 'undefined' || OFFSETS.firmware !== FW_VERSION) {
    throw new Error(`Offsets do not match firmware ${FW_VERSION}`);
  }
  if (OFFSETS.calibrated === false) {
    logger.info(`offsets: placeholder values for ${FW_VERSION}`);
  }
  await load_script(`src/firmware/calibration/${FW_VERSION}.js`);
  if (typeof GEOMETRY === 'undefined' || GEOMETRY.firmware !== FW_VERSION) {
    throw new Error(`Calibration does not match firmware ${FW_VERSION}`);
  }
  if (!GEOMETRY.calibrated) {
    logger.info(`geometry: placeholder values for ${FW_VERSION}`);
  }
  await load_script('src/firmware/impl.js');
  await load_script('src/webkit/arw.js');
  // Ask for OS notification permission before the ELF loads, so the completion
  // notice can fire at the end without a prompt interrupting the finish.
  request_notify_permission();
  const bootScript = /(?:\?|&)(?:full|debug|slow)=1\b/.test(window.location.search)
 ? 'src/native/boot.original.js'
 : 'src/native/boot.fast.js';
 await load_script(bootScript);
  await load_script('src/native/rop.js');
  await load_script('src/native/call.js');
  await load_script('src/native/arena.js');
  await load_script('src/userland.js');
  await load_script('src/webkit/fontranges-entry.js');

  if (typeof progress !== 'undefined') progress.start();
  const result = await fontranges_main();

  if (!result.ok) {
    logger.error(`verdict: ${result.verdict}`);
    flush_console_capture();
    retry_after_failure(result.verdict);
    return;
  }

  show_success();
  logger.info(`pid = ${result.verdict}`);
  try {
    await launch_payload_manager(result.verdict);
  } catch (e) {
    logger.log('[!]', `Payload Manager: ${e && e.message ? e.message : String(e)}`);
  }
  flush_console_capture();
}
//#endregion

//#region Firmware UI
// Shows the autodetected firmware under the brand line and colours it by support.
function show_firmware(fw, supported) {
  try {
    const el = document.getElementById('fw-detect');
    if (!el) return;
    el.textContent = `PS5 firmware ${fw} — ${supported ? 'supported' : 'not supported'}`;
    el.classList.remove('fw-ok', 'fw-bad');
    el.classList.add(supported ? 'fw-ok' : 'fw-bad');
    el.hidden = false;
    // Light up the chip matching the console's actual firmware.
    const chip = document.querySelector('.fw-chip[data-fw="' + fw + '"]');
    if (chip) chip.classList.add('fw-detected');
  } catch (ignore) {}
}

// Updates the console status pill (e.g. "Ready" -> "Unsupported firmware").
function set_status(text) {
  try {
    const t = document.getElementById('status-text');
    if (t) t.textContent = text;
  } catch (ignore) {}
}

//#region Auto-retry
// The native stage's file-descriptor-table reclaim (P12FD) is heap-grooming
// dependent and can miss on any firmware, but especially 14.00 where the
// offsets are unverified. A fresh page load re-randomises the heap, so on a
// retryable stage failure we reload automatically (bounded) until it lands.
const AUTO_RETRY_MAX = 10;
function retry_after_failure(verdict) {
  try {
    if (/[?&]noretry=1\b/.test(window.location.search)) return;
    const m = /[?&]retry=(\d+)/.exec(window.location.search);
    const n = m ? parseInt(m[1], 10) : 0;
    if (n >= AUTO_RETRY_MAX) {
      logger.log('[!]', `Auto-retry limit reached (${AUTO_RETRY_MAX}) — reload manually to try again.`);
      return;
    }
    const next = n + 1;
    logger.log('[!]', `Auto-retry ${next}/${AUTO_RETRY_MAX} after: ${String(verdict).split('|')[0]}`);
    const has = /[?&]retry=\d+/.test(window.location.search);
    const qs = has
      ? window.location.search.replace(/([?&])retry=\d+/, '$1retry=' + next)
      : (window.location.search ? window.location.search + '&retry=' + next : '?retry=' + next);
    setTimeout(() => { window.location.href = window.location.pathname + qs; }, 700);
  } catch (ignore) {}
}
//#endregion

// Shown once when the chain succeeds: a success banner at the bottom (the green
// twin of the red restart banner) telling the user the jailbreak is done.
function show_success() {
  try {
    const el = document.getElementById('success-banner');
    if (el) {
      el.innerHTML =
        '\uD83C\uDFC4 <strong>Jailbreak complete!</strong> Fox Gear rode the wave all the way in &mdash; your PS5 is yours now. Go have some fun. \uD83E\uDD19';
      el.hidden = false;
    }
    set_status('Jailbroken');
    if (typeof progress !== 'undefined') progress.done();
  } catch (ignore) {}
}
//#endregion

//#region Post-jailbreak: Payload Manager
// Once the native stage has executed elfldr.elf, elfldr stays resident and binds
// INADDR_ANY:9021 (elfldr/socksrv.c). It accepts a GET /?uri=<url> request,
// downloads the ELF at that URL, and launches it in its own process. Use that
// endpoint to load pldmgr.elf from the site root automatically.
const ELFLDR_HOSTS = ['127.0.0.1', 'localhost'];
const ELFLDR_PORT = 9021;
const PLDMGR_FILE = 'pldmgr.elf';
const PLDMGR_MENU_PORT = 8084; // MENU_PORT in pldmgr/include/pldmgr.h

// Same candidate/ELF-magic check as the boot scripts' elfldr.elf fetch, so a
// 404 HTML fallback page is never handed to elfldr as a payload. Returns both
// the URL and the raw bytes (the bytes come from AppCache when offline).
function pldmgr_elf_data() {
  const pageDir = window.location.href.split(/[?#]/)[0].replace(/\/[^/]*$/, '/');
  const candidates = [...new Set([
    pageDir + PLDMGR_FILE,
    window.location.origin + '/' + PLDMGR_FILE,
    pageDir + '../' + PLDMGR_FILE,
  ])];
  for (const url of candidates) {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url, false);
      xhr.overrideMimeType('text/plain; charset=x-user-defined');
      xhr.send(null);
      const text = xhr.responseText || '';
      if (text.length > 0x1000 && text.charCodeAt(0) === 0x7f &&
          text.charCodeAt(1) === 0x45 && text.charCodeAt(2) === 0x4c &&
          text.charCodeAt(3) === 0x46) {
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) {
          const c = text.charCodeAt(i);
          bytes[i] = c >= 0xF780 ? (c - 0xF780 + 0x80) : (c & 0xff);
        }
        // Diagnostics: a cache-mangled payload shows up here as a wrong byte
        // count or non-x86 e_machine before it ever reaches elfldr.
        const e_type = bytes[16] | (bytes[17] << 8);
        const e_machine = bytes[18] | (bytes[19] << 8);
        pldmgr_log(`payload source: ${url} (${bytes.length} bytes, type ${e_type}, machine 0x${e_machine.toString(16)})`);
        return { url, bytes };
      }
    } catch (ignore) {}
  }
  return null;
}

// Call the host /pldmgr-autoload relay and accept it only on the relay's own
// "OK:" reply. This matters offline: the AppCache FALLBACK serves index.html
// (status 200) for the uncached relay URL when the host is gone, and a bare
// status check would mistake that HTML for a successful hand-off, show a dead
// link, and skip the native-loopback upload. Checking the body makes the caller
// fall through to the cached-bytes upload instead.
function relay_sent_ok(url, timeout_ms) {
  return new Promise((resolve) => {
    let settled = false;
    const xhr = new XMLHttpRequest();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { xhr.abort(); } catch (ignore) {}
      resolve(false);
    }, timeout_ms);
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    xhr.open('GET', url, true);
    // The relay replies "OK: pldmgr.elf sent to elfldr"; anything else (an
    // AppCache fallback HTML page, a 502, an error) is not a real hand-off.
    xhr.onload = () => finish(xhr.status === 200 && /^OK:/.test(xhr.responseText || ''));
    xhr.onerror = () => finish(false);
    xhr.send(null);
  });
}

function elfldr_get(url, timeout_ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const xhr = new XMLHttpRequest();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { xhr.abort(); } catch (ignore) {}
      reject(new Error('timeout'));
    }, timeout_ms);
    function finish(err, ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      xhr.onload = null;
      xhr.onerror = null;
      if (err) reject(err);
      else resolve(ok);
    }
    xhr.open('GET', url, true);
    xhr.onload = () => finish(null, xhr.status === 200 || xhr.status === 0);
    xhr.onerror = () => finish(new Error('connection refused or blocked'), false);
    xhr.send(null);
  });
}

// Post-jailbreak logging: the exploit is over, so beacon each line immediately
// instead of waiting for the page to unload (which never happens while the
// user watches the dashboard link). This is what lets the host see the
// Payload Manager steps live in beacon.log.
function pldmgr_log(msg) {
  logger.info(msg);
  flush_console_capture();
}

// elfldr spawns pldmgr in its own process; the dashboard needs a moment to
// bind 127.0.0.1:8084. Probe the port through the native syscall layer
// (mixed content blocks an XHR to http://127.0.0.1). Bounded to ~10s.
async function verify_pldmgr_up() {
  if (typeof probe_tcp_port !== 'function') return null;
  for (let i = 0; i < 20; i++) {
    try {
      if (probe_tcp_port('127.0.0.1', PLDMGR_MENU_PORT)) return true;
    } catch (e) {
      return null;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// Advice shown when every elfldr delivery route fails. After an
// ALREADY_JAILBROKEN run the boot script returns before it ever loads elfldr,
// so nothing is listening on 9021 this boot and "send it manually" is wrong —
// only a reboot (which clears the already-jailbroken kernel state) lets a fresh
// run start elfldr and Payload Manager.
function pldmgr_failure_message(verdict) {
  if (/^ALREADY_JAILBROKEN/.test(String(verdict || ''))) {
    return 'Payload Manager: the console was already jailbroken on an earlier boot, so elfldr is not running this session. Reboot the PS5, then run Fox Gear again to start Payload Manager.';
  }
  return `Payload Manager: could not reach elfldr on 127.0.0.1:${ELFLDR_PORT} — send pldmgr.elf manually: python3 payload_sender.py 127.0.0.1 9021 pldmgr.elf`;
}

async function launch_payload_manager(jb_verdict) {
  const payload = pldmgr_elf_data();
  if (!payload) {
    logger.log('[!]', 'Payload Manager: pldmgr.elf was not found at the site root — load it manually.');
    return;
  }
  const payloadUrl = payload.url;

  // Preferred path whenever the host server is reachable (online mode, and
  // offline mode while the Mac still serves the site): the local server's
  // same-origin /pldmgr-autoload endpoint forwards the GET to the console's
  // own IP:9021. An HTTPS page cannot XHR directly to http://127.0.0.1:9021
  // (WebKit blocks it as mixed content), so let the host relay it instead.
  // Field-tested: the native loopback below can stall the page's JS thread,
  // so it is strictly a last resort for an unreachable host.
  const relayUrl = window.location.origin + '/pldmgr-autoload';
  try {
    if (await relay_sent_ok(relayUrl, 17000)) {
      logger.info(`Payload Manager: sent pldmgr.elf to elfldr via ${relayUrl}`);
      const up = await verify_pldmgr_up();
      if (up === false) {
        pldmgr_log(`[!] Payload Manager: relay accepted but port ${PLDMGR_MENU_PORT} never answered — pldmgr may have failed to start.`);
      } else if (up === true) {
        pldmgr_log(`Payload Manager: dashboard is up on 127.0.0.1:${PLDMGR_MENU_PORT}.`);
      }
      logger.info(`Payload Manager dashboard: http://127.0.0.1:${PLDMGR_MENU_PORT}`);
      flush_console_capture();
      set_status('Jailbroken \u00b7 Payload Manager');
      show_pldmgr_link();
      return;
    }
    // Relay reachable but did not confirm the hand-off (host gone → AppCache
    // fallback HTML, a 502, or elfldr not up): fall through to the native upload.
    pldmgr_log('[!] Payload Manager: host relay did not confirm — trying native loopback upload of the cached pldmgr.elf.');
  } catch (e) {
    pldmgr_log('[!] Payload Manager: same-origin relay unavailable, trying native loopback upload.');
  }

  // True-offline fallback (host server unreachable): push the cached
  // pldmgr.elf bytes straight to elfldr's loopback socket through the native
  // syscall layer. elfldr accepts a raw ELF stream on port 9021 (the same
  // protocol as payload_sender.py).
  if (typeof send_network_stream === 'function') {
    const native_deadline = Date.now() + 6000;
    let native_error = 'no response';
    while (Date.now() < native_deadline) {
      try {
        send_network_stream('127.0.0.1', ELFLDR_PORT, payload.bytes, 0x4000);
        pldmgr_log(`Payload Manager: sent pldmgr.elf directly to elfldr via native loopback (${payload.bytes.length} bytes)`);
        const up = await verify_pldmgr_up();
        if (up === false) {
          pldmgr_log(`[!] Payload Manager: elfldr took the upload but port ${PLDMGR_MENU_PORT} never answered — the payload may be corrupt (check the byte count above) or it crashed on start.`);
        } else if (up === true) {
          pldmgr_log(`Payload Manager: dashboard is up on 127.0.0.1:${PLDMGR_MENU_PORT}.`);
        }
        pldmgr_log(`Payload Manager dashboard: http://127.0.0.1:${PLDMGR_MENU_PORT}`);
        set_status('Jailbroken \u00b7 Payload Manager');
        show_pldmgr_link();
        return;
      } catch (e) {
        native_error = e && e.message ? e.message : String(e);
        pldmgr_log(`[!] Payload Manager: native loopback attempt failed (${native_error}).`);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    logger.log('[!]', `Payload Manager: native loopback upload failed (${native_error}); trying elfldr directly.`);
    flush_console_capture();
  }

  // Fallback for generic static hosts: ask elfldr on loopback directly. It may
  // still be binding 9021 right after the native stage returns, so retry briefly
  // across both loopback names. Failures are advisory: [!] does not trip the
  // restart banner or mark the chain failed.
  const deadline = Date.now() + 6000;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    for (const host of ELFLDR_HOSTS) {
      const url = `http://${host}:${ELFLDR_PORT}/?uri=${encodeURIComponent(payloadUrl)}`;
      try {
        if (await elfldr_get(url, 1500)) {
          logger.info(`Payload Manager: sent pldmgr.elf to elfldr at ${host}:${ELFLDR_PORT}`);
          const up = await verify_pldmgr_up();
          if (up === false) {
            pldmgr_log(`[!] Payload Manager: elfldr accepted but port ${PLDMGR_MENU_PORT} never answered — pldmgr may have failed to start.`);
          } else if (up === true) {
            pldmgr_log(`Payload Manager: dashboard is up on 127.0.0.1:${PLDMGR_MENU_PORT}.`);
          }
          logger.info(`Payload Manager dashboard: http://127.0.0.1:${PLDMGR_MENU_PORT}`);
          flush_console_capture();
          set_status('Jailbroken \u00b7 Payload Manager');
          show_pldmgr_link();
          return;
        }
      } catch (e) {
        lastError = e && e.message ? e.message : String(e);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (/^ALREADY_JAILBROKEN/.test(String(jb_verdict || ''))) {
    logger.log('[!]', pldmgr_failure_message(jb_verdict));
  } else {
    logger.log('[!]', `Payload Manager: could not reach elfldr on 127.0.0.1:${ELFLDR_PORT} (${lastError}).`);
    logger.log('[!]', pldmgr_failure_message(jb_verdict));
  }
}

function show_pldmgr_link() {
  try {
    const el = document.getElementById('pldmgr-link');
    if (!el) return;
    el.innerHTML =
      `Payload Manager: <a href="http://127.0.0.1:${PLDMGR_MENU_PORT}" target="_blank" rel="noopener">http://127.0.0.1:${PLDMGR_MENU_PORT}</a>`;
    el.hidden = false;
  } catch (ignore) {}
}
//#endregion

main().catch((error) => {
  logger.error((error && error.stack) || error);
  flush_console_capture();
});
