//#region Logger
const logger = {
  init() {
    this.console = document.getElementById('console');
  },

  info(msg) {
    this.log('[+]', msg);
  },

  error(msg) {
    this.log('[-]', msg);
  },

  log(prefix, msg) {
    if (this.console) {
      const line = `${prefix} ${String(msg).replace(/\n/g, `\n${prefix} `)}\n`;
      if (prefix === '[-]') {
        // Negative/error lines render red, and a restart notice is surfaced.
        const span = document.createElement('span');
        span.className = 'log-err';
        span.textContent = line;
        this.console.appendChild(span);
        this.restart_notice();
      } else {
        this.console.append(line);
      }
      this.console.scrollTop = this.console.scrollHeight;
    }

    if (typeof beacon === 'function') {
      try {
        beacon('LOG', `${prefix} ${String(msg)}`.replace(/\n/g, ' ').slice(0, 400));
        flush_beacons();
      } catch (ignore_beacon) {}
    }
  },

  // Shown once per page load, the first time an error ([-]) is logged: tells the
  // user the run failed and they should restart. On an auto-retry the page
  // reloads and this clears; on a dead-end it stays visible.
  restart_notice() {
    if (this._restart_shown) return;
    this._restart_shown = true;
    try {
      const el = document.getElementById('restart-banner');
      if (el) el.hidden = false;
    } catch (ignore_restart) {}
    try { if (typeof progress !== 'undefined') progress.fail(); } catch (ignore_pf) {}
  },
};
//#endregion

//#region log
function log(message) {
  logger.info(String(message));
}
//#endregion

//#region On-screen progress steps
// Mirror a curated set of chain milestones to the on-screen #console so the page
// shows a clean step-by-step from beginning to end — one line per step (deduped),
// not every internal probe. screen_step() is called from beacon() (the single
// funnel every event flows through: fr_log, probePost, verdict all route there),
// so it covers the whole chain regardless of PROBE_SEND (that only gates the
// network sends). Each step fires once; any step reporting a failure shows ✗.
// Kept to ~20 lines on purpose — logging every event mid-run would allocate DOM
// nodes during the heap groom (the OOM class).
//
// Each rule is [match, label]: `match` is tested as a prefix of the step key
// (the tag, or for PROBE-POST/PRE the name before '|' in the data). Ordered
// roughly by when they happen so the screen reads top-to-bottom.
const SCREEN_STEPS = [
  // ── WebKit / arbitrary R/W ──
  ['LOAD_ENTER', 'WebKit: bootstrap'],
  ['STRING_SCAN', 'WebKit: heap groom'],
  ['CAL_TARGET', 'WebKit: heap calibrated'],
  ['RESOLVE', 'WebKit: R/W primitive ready'],
  // ── FontRanges client walk / native handoff ──
  ['BUCKET-COUNT', 'FontRanges: client buckets harvested'],
  ['OBSERVER', 'FontRanges: observer client found'],
  ['HANDOFF_BEGIN', 'FontRanges: native handoff begin'],
  ['HANDOFF_READY', 'FontRanges: native handoff ready'],
  // ── Kernel ──
  ['p12proc-allproc', 'Kernel: process table located'],
  ['p12esc2-root', 'Kernel: root credentials'],
  ['p12esc-root', 'Kernel: root credentials'],
  ['p12esc2-proc', 'Kernel: process credentials'],
  ['p12esc-proc', 'Kernel: process credentials'],
  ['p12esc2-sdk-rw', 'Kernel: read/write established'],
  // ── jitshm RWX code execution ──
  ['p12fd-jitshm533', 'jitshm: create'],
  ['p12fd-jitshm534', 'jitshm: RWX alias'],
  ['p12esc2-jitshm-exec', 'jitshm: code execution proven'],
  ['p12esc2-ld-jx-rwx', 'jitshm: RWX mapping ready'],
  // ── ELF payload ──
  ['p12esc2-pa-ready', 'ELF: payload args ready'],
  ['p12esc2-elx-fetch', 'ELF: downloaded'],
  ['p12esc2-elx-loaded', 'ELF: image loaded'],
  ['p12esc2-elf-exec', 'ELF: executed'],
  ['p12esc2-elx-ret', 'ELF: entry returned'],
];

const screen_shown = new Set();

function screen_step(tag, data) {
  try {
    if (typeof logger === 'undefined') return;
    if (tag === 'LOG') return; // already printed by logger; avoid re-entry

    const d = String(data == null ? '' : data);
    // PROBE-POST / PROBE-PRE carry the real step name in the data (before '|').
    const key = tag === 'PROBE-POST' || tag === 'PROBE-PRE' ? d.split('|')[0] : tag;
    const failed = tag === 'ABORT' || tag === 'REJECT' || /\bok=0\b|fail|panic|refuse/i.test(d);

    let label = null;
    let matchedIdx = -1;
    for (let i = 0; i < SCREEN_STEPS.length; i++) {
      if (key.indexOf(SCREEN_STEPS[i][0]) === 0) {
        label = SCREEN_STEPS[i][1];
        matchedIdx = i;
        break;
      }
    }

    if (failed) {
      const what = label || key || tag;
      const fkey = 'FAIL:' + what;
      if (screen_shown.has(fkey)) return; // one failure line per step
      screen_shown.add(fkey);
      if (typeof progress !== 'undefined') progress.fail(what);
      // For PROBE-POST/PRE the data is "name|extra" — show just the extra as the reason.
      const detail = tag === 'PROBE-POST' || tag === 'PROBE-PRE' ? d.slice(d.indexOf('|') + 1) : d;
      const reason = String(detail).slice(0, 90).trim();
      logger.error(`\u2717 ${what}${reason ? ' \u2014 ' + reason : ''}`);
      return;
    }

    if (!label || screen_shown.has(label)) return; // one line per step
    screen_shown.add(label);
    if (typeof progress !== 'undefined') progress.advance(matchedIdx, label);
    logger.info(`\u2713 ${label}`);
  } catch (ignore_screen_step) {}
}
//#endregion

//#region Progress bar + completion notification
// Drives the on-page progress bar from the same milestone funnel as screen_step
// (beacon() -> screen_step()), so the fill reflects real chain progress, not a
// timed animation. The ELF fetch is a blocking sync XHR, so this is a milestone
// bar (ELF download is one of the final steps), not a byte-level download meter.
const progress = {
  _max: -1,
  _failed: false,
  _total: typeof SCREEN_STEPS !== 'undefined' ? SCREEN_STEPS.length : 24,
  _box() { return document.getElementById('progress'); },
  _set(pct, label, state) {
    try {
      const fill = document.getElementById('progress-fill');
      const lab = document.getElementById('progress-label');
      const pc = document.getElementById('progress-pct');
      const box = this._box();
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      if (fill) fill.style.width = clamped + '%';
      if (pc) pc.textContent = clamped + '%';
      if (lab && label != null) lab.textContent = label;
      if (box) {
        box.setAttribute('aria-valuenow', String(clamped));
        if (state) box.classList.add(state);
      }
    } catch (ignore_set) {}
  },
  // Shown while the chain is working, before the first milestone lands.
  start() {
    if (this._failed) return;
    this._set(4, 'Running exploit chain\u2026', null);
  },
  // Advance to a milestone by its index in SCREEN_STEPS. Last sliver is held back
  // for show_success(), so the bar only hits 100% on confirmed success.
  advance(idx, label) {
    if (this._failed || idx <= this._max) return;
    this._max = idx;
    const pct = Math.min(96, ((idx + 1) / this._total) * 100);
    this._set(pct, label || null, null);
  },
  // Confirmed success: fill to 100%, flip to the Fox Gear done state, notify.
  done(label) {
    if (this._failed) return;
    this._set(100, label || 'Jailbreak complete \u00b7 Fox Gear', 'is-done');
    // Confirmation right under the bar — always on-screen, unlike the bottom banner.
    try {
      const dn = document.getElementById('done-note');
      if (dn) {
        dn.textContent = '\u2713 JAILBROKEN \u2014 your PS5 is yours now.';
        dn.hidden = false;
      }
    } catch (ignore_dn) {}
    fox_notify('Fox Gear', 'Jailbreak complete \u2014 your PS5 is yours now.');
  },
  // A step failed. Specific `what` wins; a later generic call won't overwrite it.
  fail(what) {
    try {
      if (this._failed && !what) return;
      this._failed = true;
      const box = this._box();
      const lab = document.getElementById('progress-label');
      if (box) { box.classList.remove('is-done'); box.classList.add('is-fail'); }
      if (lab) lab.textContent = what ? 'Failed \u2014 ' + String(what).slice(0, 42) : 'Failed';
    } catch (ignore_fail) {}
  },
};

// Ask for OS notification permission up front — before the ELF loads — so the
// completion notice can fire at the end without a prompt getting in the way.
function request_notify_permission() {
  try {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'default' && typeof Notification.requestPermission === 'function') {
      const r = Notification.requestPermission();
      if (r && typeof r.catch === 'function') r.catch(function () {});
    }
  } catch (ignore_perm) {}
}

// Fire one OS-level notification on completion. No-ops where unsupported or not
// granted (e.g. the PS5 browser) — the on-page banner is always the source of truth.
let _fox_notified = false;
function fox_notify(title, body) {
  try {
    if (_fox_notified) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    _fox_notified = true;
    new Notification(title, { body: body, tag: 'fox-gear' });
  } catch (ignore_notify) {}
}
//#endregion

//#region convert
function to_number(value) {
  if (typeof value === 'bigint') {
    if (value < -9007199254740991n || value > 9007199254740991n) throw new RangeError('value outside safe integer range');
    return Number(value);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError('value must be a safe integer or BigInt');
  return value;
}

function to_bigint(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new TypeError('value must be a safe integer or BigInt');
}
function to_hex(value) {
  return '0x' + BigInt.asUintN(64, to_bigint(value)).toString(16).padStart(16, '0');
}

const toHex = to_hex;
//#endregion

//#region abi
const O_RDONLY = 0;
const O_WRONLY = 1;
const O_RDWR = 2;
const O_CREAT = 0x200;
const O_TRUNC = 0x400;
const O_APPEND = 0x8;
const O_NONBLOCK = 0x4;

const PROT_READ = 0x1;
const PROT_WRITE = 0x2;
const PROT_EXEC = 0x4;
const PROT_NONE = 0x0;
const PROT_RWX = PROT_READ | PROT_WRITE | PROT_EXEC;
const MAP_SHARED = 0x1;
const MAP_PRIVATE = 0x2;
const MAP_FIXED = 0x10;
const MAP_ANONYMOUS = 0x1000;

const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 28;
const SOCK_STREAM = 1;
const SOCK_DGRAM = 2;
const SOL_SOCKET = 0xffff;
const SO_REUSEADDR = 4;
const SO_NOSIGPIPE = 0x800;

const LIBKERNEL_HANDLE = 0x2001;

const STDIN_FILENO = 0;
const STDOUT_FILENO = 1;
const STDERR_FILENO = 2;

const SYSCALL = {
  read: 0x3,
  write: 0x4,
  open: 0x5,
  close: 0x6,
  unlink: 0xa,
  chmod: 0xf,
  getpid: 0x14,
  setuid: 0x17,
  getuid: 0x18,
  recvfrom: 0x1d,
  accept: 0x1e,
  getsockname: 0x20,
  kill: 0x25,
  pipe: 0x2a,
  ioctl: 0x36,
  munmap: 0x49,
  mprotect: 0x4a,
  dup2: 0x5a,
  fcntl: 0x5c,
  select: 0x5d,
  fsync: 0x5f,
  socket: 0x61,
  connect: 0x62,
  bind: 0x68,
  setsockopt: 0x69,
  listen: 0x6a,
  getsockopt: 0x76,
  netgetiflist: 0x7d,
  rename: 0x80,
  sendto: 0x85,
  socketpair: 0x87,
  mkdir: 0x88,
  rmdir: 0x89,
  stat: 0xbc,
  fstat: 0xbd,
  sysctl: 0xca,
  nanosleep: 0xf0,
  getdents: 0x110,
  sched_yield: 0x14b,
  sigaction: 0x1a0,
  thr_exit: 0x1af,
  thr_self: 0x1b0,
  umtx_op: 0x1c6,
  thr_new: 0x1c7,
  rtprio_thread: 0x1d2,
  mmap: 0x1dd,
  lseek: 0x1de,
  ftruncate: 0x1e0,
  cpuset_getaffinity: 0x1e7,
  cpuset_setaffinity: 0x1e8,
  jitshm_create: 0x215,
  jitshm_alias: 0x216,
  is_in_sandbox: 0x249,
  dlsym: 0x24f,
  dynlib_load_prx: 0x252,
  dynlib_unload_prx: 0x253,
  randomized_path: 0x25a,
};
//#endregion

//#region version
const VERSION_STRING = 'Galberik Userland 1.0';
let FW_VERSION = '';

const version = {
  console: undefined,
  major: undefined,
  minor: undefined,

  init() {
    const ua = navigator.userAgent;

    logger.info(`Agent: ${ua}`);

    const match = /PlayStation\s+(\d+)[/ ](\d+)\.(\d+)/.exec(ua);
    if (!match) {
      throw new Error(`Unsupported user agent: ${ua}`);
    }

    const [, console, major, minor] = match;

    this.console = Number.parseInt(console, 10);
    this.major = Number.parseInt(major, 10);
    this.minor = Number.parseInt(minor, 16);
    FW_VERSION = this.toString();
  },
  toString() {
    if (this.major === undefined || this.minor === undefined) {
      throw new Error('Version has not been initialized');
    }

    return `${this.major}.${this.minor.toString(16).padStart(2, '0')}`;
  },
};
//#endregion

//#region syscall
function native_syscall(id, args = [], ret_slot = 0) {
  if (!native_context) throw new Error('native context is not ready');
  return BigInt.asIntN(64, native_call(native_context.targets.syscall_wrapper, args, RESULT_OFF, id, ret_slot));
}

function syscall(id, ...args) {
  return native_syscall(id, args);
}
function call(address, ...args) {
  return native_call(address, args);
}

function read_null_terminated_string(address) {
  return read_string(address);
}
//#endregion

//#region Result
class ExploitError extends Error {
  constructor(code, data) {
    super(code);
    this.name = 'ExploitError';
    this.code = code;
    this.data = data || {};
  }
}

function fields(data) {
  let out = '';
  if (data) for (const key of Object.keys(data)) out += `|${key}=${data[key]}`;
  return out;
}

function settle(value, ok) {
  if (terminal) return;
  terminal = true;
  beacon('VERDICT', value);
  flush_beacons();
  resolve_userland({ ok, verdict: value });
}
//#endregion
