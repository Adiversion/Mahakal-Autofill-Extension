// Mahakal Darshan Autofill — MV3 Service Worker
import { loadVault, saveVault } from './lib/vault.js';

// ─── CDP trusted-input bridge ─────────────────────────────────────────────
// HTMLElement.click() yields isTrusted === false, which some Angular listeners
// ignore. chrome.debugger lets us dispatch real mouse events so isTrusted === true.
// Used for clicks (slot cards, Continue, selects/radios/dropdown options) and
// for typing (per-keystroke Input.dispatchKeyEvent = real typist events).
// Each call attaches and detaches the debugger session for its tab.
const _cdpChains = new Map(); // tabId -> Promise (serializes attach/detach per tab)

function _cdpSend(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(res);
    });
  });
}

function _cdpAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve();
    });
  });
}

function _cdpDetach(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); });
  });
}

// A fill run can touch dozens of fields; attaching/detaching for each one makes
// Chrome's "is debugging this browser" bar strobe and adds attach latency. While
// a run holds the session (CDP_BEGIN..CDP_END) every trusted action reuses it and
// only the first call attaches.
const _cdpHolds = new Map(); // tabId -> { timer, deadline }
const CDP_HOLD_MAX_MS = 120000; // safety cap: never hold a session longer than this

function _cdpHeld(tabId) {
  const hold = _cdpHolds.get(tabId);
  return Boolean(hold) && Date.now() <= hold.deadline;
}

function _dropCdpHold(tabId) {
  const hold = _cdpHolds.get(tabId);
  if (!hold) return;
  clearTimeout(hold.timer);
  _cdpHolds.delete(tabId);
}

function _enqueueCdp(tabId, fn) {
  const prev = _cdpChains.get(tabId) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  _cdpChains.set(tabId, run.catch(() => {}));
  return run;
}

function _withCdp(tabId, fn) {
  if (!chrome.debugger) throw new Error('debugger permission unavailable');
  return _enqueueCdp(tabId, async () => {
    let didAttach = false;
    if (_cdpHeld(tabId)) {
      // Reuse the held session unless it silently went away (navigation, DevTools).
      try {
        await _cdpSend(tabId, 'Runtime.evaluate', { expression: '1', returnByValue: true });
      } catch (_) {
        _dropCdpHold(tabId);
      }
    }
    if (!_cdpHeld(tabId)) {
      try {
        await _cdpAttach(tabId);
        didAttach = true;
      } catch (e) {
        // DevTools already attached — can't share the session. Signal caller to fall back.
        throw new Error(`CDP attach failed: ${e.message}`);
      }
    }
    try {
      await _cdpSend(tabId, 'DOM.enable').catch(() => {});
      await _cdpSend(tabId, 'Runtime.enable').catch(() => {});
      return await fn();
    } finally {
      if (didAttach && !_cdpHeld(tabId)) await _cdpDetach(tabId);
    }
  });
}

// Opens one debugger session for a whole fill run (all fields reuse it).
async function cdpBeginHold(tabId) {
  return _enqueueCdp(tabId, async () => {
    if (_cdpHeld(tabId)) return true;
    _dropCdpHold(tabId);
    try {
      await _cdpAttach(tabId);
    } catch (e) {
      // DevTools (or another client) holds the tab — stay on the per-call path.
      throw new Error(`CDP attach failed: ${e.message}`);
    }
    const hold = { deadline: 0, timer: null };
    hold.deadline = Date.now() + CDP_HOLD_MAX_MS;
    hold.timer = setTimeout(() => {
      cdpEndHold(tabId).catch(() => {});
    }, CDP_HOLD_MAX_MS);
    _cdpHolds.set(tabId, hold);
    await _cdpSend(tabId, 'DOM.enable').catch(() => {});
    await _cdpSend(tabId, 'Runtime.enable').catch(() => {});
    return true;
  });
}

// Closes the run's session (also the safety-net path when the cap fires).
function cdpEndHold(tabId) {
  const wasHeld = _cdpHolds.has(tabId);
  _dropCdpHold(tabId);
  if (!wasHeld) return Promise.resolve();
  return _enqueueCdp(tabId, async () => {
    await _cdpDetach(tabId);
  });
}

// A native <select> can only change through real user input: assigning .value and
// dispatching a synthetic change leaves isTrusted === false. A focused, closed
// <select> steps its selection (firing trusted input/change) on ArrowUp/ArrowDown,
// so walk to the wanted option with key events instead of touching the DOM.
async function trustedSelect(tabId, selector, optionIndex) {
  return _withCdp(tabId, async () => {
    const nodeId = await _cdpNodeId(tabId, selector);
    await _cdpSend(tabId, 'DOM.scrollIntoViewIfNeeded', { nodeId }).catch(() => {});
    await new Promise((r) => setTimeout(r, 40)); // let scroll settle
    await _cdpSend(tabId, 'DOM.focus', { nodeId });

    const { object } = await _cdpSend(tabId, 'DOM.resolveNode', { nodeId });
    const readState = async () => {
      const res = await _cdpSend(tabId, 'Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function () { return { current: this.selectedIndex, value: this.value }; }`,
        returnByValue: true,
      });
      return res?.result?.value ?? null;
    };

    const press = async (key, vk) => {
      await _cdpSend(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown', key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      });
      await _cdpSend(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      });
      await new Promise((r) => setTimeout(r, 20));
    };

    const target = Number(optionIndex);
    let state = await readState();
    if (!state || !Number.isFinite(target) || target < 0) {
      throw new Error('Select option not found');
    }

    for (let i = 0; i < 40 && state.current !== target; i++) {
      const down = state.current < target;
      await press(down ? 'ArrowDown' : 'ArrowUp', down ? 40 : 38);
      state = await readState();
      if (!state) break;
    }
    return { value: state?.value ?? null };
  });
}

// Resolves a selector to a DOM nodeId (throws when the selector matches nothing).
async function _cdpNodeId(tabId, selector) {
  const { root } = await _cdpSend(tabId, 'DOM.getDocument');
  const { nodeId } = await _cdpSend(tabId, 'DOM.querySelector', {
    nodeId: root.nodeId, selector,
  });
  if (!nodeId) throw new Error('Element not found: ' + selector);
  return nodeId;
}

// Resolves the element to viewport-relative centre coords via Runtime.callFunctionOn.
// (DOM.getBoxModel quads are page-relative on some Chrome builds -> off-by-scroll misses.)
async function _cdpClickPoint(tabId, selector) {
  const nodeId = await _cdpNodeId(tabId, selector);

  await _cdpSend(tabId, 'DOM.scrollIntoViewIfNeeded', { nodeId }).catch(() => {});
  await new Promise((r) => setTimeout(r, 50)); // let scroll settle

  const { object } = await _cdpSend(tabId, 'DOM.resolveNode', { nodeId });
  const { result } = await _cdpSend(tabId, 'Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: `function () {
      const r = this.getBoundingClientRect();
      if (!r || r.width === 0 || r.height === 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }`,
    returnByValue: true,
  });
  return result?.value ?? null;
}

async function trustedClick(tabId, selector) {
  return _withCdp(tabId, async () => {
    const pt = await _cdpClickPoint(tabId, selector);
    if (!pt) throw new Error('Element not clickable: ' + selector);
    const { x, y } = pt;

    await _cdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved', x, y, button: 'none', buttons: 0,
    }).catch(() => {});
    await _cdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
    });
    await _cdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
    });
    return true;
  });
}
// ─────────────────────────────────────────────────────────────────────────

// ─── CDP trusted typing ──────────────────────────────────────────────────
// Setting .value / dispatching InputEvent yields isTrusted === false, which
// Angular's value accessors and material autocomplete ignore. Real key events
// dispatched through chrome.debugger are trusted, so validation, masks and
// autocomplete filtering all run exactly as they would for a human typist.
function _vkFor(ch) {
  if (/^[0-9]$/.test(ch)) return ch.charCodeAt(0);
  if (/^[a-z]$/i.test(ch)) return ch.toUpperCase().charCodeAt(0);
  const map = {
    ' ': 32, '.': 190, ',': 188, '-': 189, '@': 50, '/': 191,
    ':': 186, ';': 186, '+': 187, '_': 189, '(': 57, ')': 48,
  };
  return map[ch] ?? 0;
}

async function trustedType(tabId, selector, text, opts = {}) {
  const value = String(text ?? '');
  if (!value) return true;
  return _withCdp(tabId, async () => {
    const nodeId = await _cdpNodeId(tabId, selector);
    await _cdpSend(tabId, 'DOM.scrollIntoViewIfNeeded', { nodeId }).catch(() => {});
    await new Promise((r) => setTimeout(r, 40)); // let scroll settle
    await _cdpSend(tabId, 'DOM.focus', { nodeId });

    // Replace instead of append: select the current content inside the page
    // (selection itself needs no events, so this is safe to do from JS).
    const { object } = await _cdpSend(tabId, 'DOM.resolveNode', { nodeId });
    if (object?.objectId) {
      await _cdpSend(tabId, 'Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function () {
          try {
            if (typeof this.select === 'function') { this.select(); }
            else if (this.isContentEditable) {
              const range = document.createRange();
              range.selectNodeContents(this);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
            }
          } catch (_) {}
        }`,
      }).catch(() => {});
    }

    if (opts.mode === 'insertText') {
      await _cdpSend(tabId, 'Input.insertText', { text: value });
      return true;
    }

    for (const ch of value) {
      const vk = _vkFor(ch);
      await _cdpSend(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: ch,
        text: ch,
        unmodifiedText: ch,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
      });
      await _cdpSend(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: ch,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
      });
      // Small gap so Angular's input debounce/validation keeps up per keystroke.
      await new Promise((r) => setTimeout(r, 12));
    }
    return true;
  });
}
// ─────────────────────────────────────────────────────────────────────────

const PORTAL_HOST_PATTERN = /(^|\.)(shrimahakaleshwar\.mp\.gov\.in|mponline\.gov\.in|mahakaleshwar\.mp\.gov\.in)$/i;
const WATCHER_KEY = 'mahakalAutoWatcherV1';
const REMINDERS_KEY = 'mahakalAartiRemindersV1';
const REMINDER_LEAD_MINUTES = 5;

const PORTAL_MODE_URLS = {
  sheeghra_darshan: 'https://www.shrimahakaleshwar.mp.gov.in/services/slot-booking?type=sheeghra-darshan',
  bhasma_aarti: 'https://www.shrimahakaleshwar.mp.gov.in/services/bhasmaarti',
  advance_bhasma_aarti: 'https://www.shrimahakaleshwar.mp.gov.in/services/advance-bhasmaarti',
  sandhya_aarti: 'https://www.shrimahakaleshwar.mp.gov.in/services/sandhya-aarti',
  shayan_aarti: 'https://www.shrimahakaleshwar.mp.gov.in/services/shayan-aarti',
  dharmshala: 'https://www.shrimahakaleshwar.mp.gov.in/services/dharmshala-slot-booking',
};

const pendingReloadTimers = new Map();
const tabLoadSeq = new Map();
const tabEvalGeneration = new Map();
const autoFilledLoadKeys = new Map();
const autoFilledBanners = new Map();

let cachedClockSync = { offsetMs: 0, checkedAt: 0, ok: false };

function getEffectiveServerOffsetMs() {
  if (!cachedClockSync.ok || !Number.isFinite(cachedClockSync.offsetMs)) return 0;
  // Clamp to +-10 minutes against bogus Date headers; only delay when PC is ahead of server
  // (when PC is behind server, Angular's own new Date().getHours() >= 8 still uses PC clock).
  const clamped = Math.max(-600000, Math.min(600000, cachedClockSync.offsetMs));
  return Math.min(0, clamped);
}

async function syncTempleServerClock(force = false) {
  if (!force && cachedClockSync.ok && Date.now() - cachedClockSync.checkedAt < 60000) {
    return cachedClockSync;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const t0 = Date.now();
    const res = await fetch('https://prod-api.mahakal.brainabove.net/public/api/v1/id_proof_types', {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timer);
    const t1 = Date.now();
    const dateHdr = res.headers.get('date');
    if (dateHdr) {
      const serverMs = Date.parse(dateHdr);
      if (Number.isFinite(serverMs)) {
        const localMid = Math.round((t0 + t1) / 2);
        cachedClockSync = { offsetMs: serverMs - localMid, checkedAt: t1, ok: true };
        return cachedClockSync;
      }
    }
  } catch (_) {}
  return cachedClockSync;
}

const TIMED_WINDOWS = {
  bhasma_aarti: { openHour: 8, openMinute: 0, openSecond: 0, closeHour: 24, closeMinute: 0 },
  sandhya_aarti: { openHour: 12, openMinute: 0, openSecond: 0, closeHour: 18, closeMinute: 30 },
  shayan_aarti: { openHour: 16, openMinute: 0, openSecond: 0, closeHour: 22, closeMinute: 0 },
};

function getWindowStateIst(mode) {
  const win = TIMED_WINDOWS[mode] || TIMED_WINDOWS.bhasma_aarti;
  const ist = new Date(Date.now() + getEffectiveServerOffsetMs() + 5.5 * 3600 * 1000);
  const secsOfDay = ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds();
  const openSecs = win.openHour * 3600 + win.openMinute * 60;
  const closeSecs = win.closeHour * 3600 + win.closeMinute * 60;
  return {
    ...win,
    isOpen: secsOfDay >= openSecs && secsOfDay < closeSecs,
    // 5-minute opening rush window (8:00–8:05 / 12:00–12:05 / 4:00–4:05) with precision sub-phases:
    //   0–60s  (isUltraRush): 600ms retry after server responds
    //   60–120s (isCriticalRush): 1000ms retry (Tatkal sells out in < 2 mins!)
    //   120–300s (isOpeningRush): 1800ms retry for delayed openings
    isOpeningRush: secsOfDay >= openSecs && secsOfDay < Math.min(closeSecs, openSecs + 300),
    isCriticalRush: secsOfDay >= openSecs && secsOfDay < Math.min(closeSecs, openSecs + 120),
    isUltraRush: secsOfDay >= openSecs && secsOfDay < Math.min(closeSecs, openSecs + 60),
    isBeforeOpen: secsOfDay < openSecs,
  };
}

function getMaxPersonsForMode(mode) {
  return mode === 'sheeghra_darshan' || mode === 'dharmshala' ? 6 : 5;
}

function detectPortalServiceFromUrl(urlStr) {
  try {
    const u = new URL(urlStr || '');
    if (!PORTAL_HOST_PATTERN.test(u.hostname)) return null;
    const path = u.pathname.toLowerCase();
    // Never treat /services/login?returnUrl=%2Fbhasmaarti as an active booking route!
    if (/(^|\/)login(\/|$)/.test(path)) return null;
    const search = u.search.toLowerCase();
    if (path.includes('sheeghra-darshan') || path.includes('shighra-darshan') || (path.includes('slot-booking') && (search.includes('sheeghra-darshan') || search.includes('shighra-darshan')))) {
      return 'sheeghra_darshan';
    }
    if (path.includes('advance-bhasmaarti') || path.includes('bhasmaarti-request')) return 'advance_bhasma_aarti';
    if (path.includes('bhasmaarti') || path.includes('bhasm-aarti')) return 'bhasma_aarti';
    if (path.includes('sandhya-aarti')) return 'sandhya_aarti';
    if (path.includes('shayan-aarti')) return 'shayan_aarti';
    if (path.includes('dharmshala')) return 'dharmshala';
    return null;
  } catch (_) {
    return null;
  }
}

function isTimedService(mode) {
  return mode === 'bhasma_aarti' || mode === 'sandhya_aarti' || mode === 'shayan_aarti';
}

function isReloadableBookingRoute(urlStr) {
  return isTimedService(detectPortalServiceFromUrl(urlStr));
}

function isWidgetSupportedRoute(urlStr) {
  return detectPortalServiceFromUrl(urlStr) !== null;
}

const MODE_LABELS = {
  sheeghra_darshan: 'Sheeghra Darshan',
  bhasma_aarti: 'Tatkal Bhasma Aarti',
  advance_bhasma_aarti: 'Advance Bhasma Aarti',
  sandhya_aarti: 'Sandhya Aarti',
  shayan_aarti: 'Shayan Aarti',
  dharmshala: 'Dharmshala Booking',
};

async function runFillFromVault(tabId, { mode = 'bhasma_aarti', batchIndex = null, autoContinue = false } = {}) {
  const vault = await loadVault();
  const devotees = vault.devotees || [];
  if (devotees.length === 0) {
    return { ok: false, error: 'No devotees saved in extension vault yet.' };
  }
  const maxAllowed = getMaxPersonsForMode(mode);

  let selected;
  if (typeof batchIndex === 'number' && batchIndex >= 0) {
    selected = devotees.slice(batchIndex * maxAllowed, (batchIndex + 1) * maxAllowed);
  } else {
    const selectedSet = new Set(vault.selectedIds || []);
    selected = devotees.filter((d) => selectedSet.has(d.id)).slice(0, maxAllowed);
    if (selected.length === 0) {
      selected = devotees.slice(0, maxAllowed);
    }
  }
  if (selected.length === 0) {
    return { ok: false, error: 'No devotees in selected batch.' };
  }

  return injectAndRun(tabId, {
    action: 'FILL_BOOKING_FORM',
    bookingMode: mode,
    personCount: selected.length,
    preferredDate: vault.bookingPrefs?.preferredDate || '',
    preferredSlot: vault.bookingPrefs?.preferredSlot || '',
    contact: vault.contact,
    devotees: selected,
    autoContinue: Boolean(autoContinue),
  });
}

function getWatcher() {
  return new Promise((resolve) => {
    chrome.storage.local.get([WATCHER_KEY], (res) => {
      const raw = res?.[WATCHER_KEY] || {};
      const legacyCombined = Boolean(raw.autoFillAndContinue);
      resolve({
        armed: false,
        tabId: null,
        mode: 'bhasma_aarti',
        autoReload: false,
        retryMs: 2000,
        ...raw,
        autoFill: typeof raw.autoFill === 'boolean' ? raw.autoFill : legacyCombined,
        autoContinue: typeof raw.autoContinue === 'boolean' ? raw.autoContinue : legacyCombined,
      });
    });
  });
}

function setWatcher(patch) {
  return new Promise(async (resolve) => {
    const prev = await getWatcher();
    const next = { ...prev, ...patch };
    chrome.storage.local.set({ [WATCHER_KEY]: next }, () => resolve(next));
  });
}

function getReminders() {
  return new Promise((resolve) => {
    chrome.storage.local.get([REMINDERS_KEY], (res) => {
      const raw = res?.[REMINDERS_KEY] || {};
      resolve({
        bhasma_aarti: Boolean(raw.bhasma_aarti),
        sandhya_aarti: Boolean(raw.sandhya_aarti),
        shayan_aarti: Boolean(raw.shayan_aarti),
      });
    });
  });
}

async function setReminders(patch) {
  const prev = await getReminders();
  const next = { ...prev, ...patch };
  await new Promise((resolve) => chrome.storage.local.set({ [REMINDERS_KEY]: next }, resolve));
  await syncReminderAlarms(next);
  return next;
}

function getReminderClockLabel(mode) {
  const win = TIMED_WINDOWS[mode];
  if (!win) return '';
  let totalMins = win.openHour * 60 + win.openMinute - REMINDER_LEAD_MINUTES;
  if (totalMins < 0) totalMins += 24 * 60;
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  const ap = h >= 12 ? 'PM' : 'AM';
  const hh = h % 12 || 12;
  return `${hh}:${String(m).padStart(2, '0')} ${ap}`;
}

function getNextReminderEpochMs(mode) {
  const win = TIMED_WINDOWS[mode];
  if (!win) return null;
  const nowMs = Date.now();
  const istNow = new Date(nowMs + 5.5 * 3600 * 1000);
  const openSecs = win.openHour * 3600 + win.openMinute * 60 + (win.openSecond || 0);
  const remSecs = openSecs - REMINDER_LEAD_MINUTES * 60;
  const nowSecs = istNow.getUTCHours() * 3600 + istNow.getUTCMinutes() * 60 + istNow.getUTCSeconds();
  let deltaSec = remSecs - nowSecs;
  if (deltaSec <= 10) deltaSec += 24 * 3600;
  return nowMs + deltaSec * 1000;
}

async function syncReminderAlarms(remindersInput = null) {
  if (!chrome.alarms) return { ok: false, error: 'alarms API unavailable — reload extension on chrome://extensions' };
  const reminders = remindersInput || (await getReminders());
  for (const mode of Object.keys(TIMED_WINDOWS)) {
    const alarmName = `mahakal-reminder-${mode}`;
    try {
      await chrome.alarms.clear(alarmName);
    } catch (_) {}
    if (reminders[mode]) {
      const when = getNextReminderEpochMs(mode);
      if (when) {
        try {
          chrome.alarms.create(alarmName, { when, periodInMinutes: 1440 });
        } catch (_) {}
      }
    }
  }
  return { ok: true };
}

function createDesktopNotification(notifId, options) {
  return new Promise((resolve) => {
    if (!chrome.notifications?.create) {
      return resolve({ ok: false, error: 'notifications permission not active — click Reload on chrome://extensions' });
    }
    try {
      chrome.notifications.create(notifId, options, (createdId) => {
        const err = chrome.runtime.lastError?.message || '';
        if (err) return resolve({ ok: false, error: err });
        resolve({ ok: true, id: createdId || notifId });
      });
    } catch (e) {
      resolve({ ok: false, error: e?.message || String(e) });
    }
  });
}

function getNotificationPermissionLevel() {
  return new Promise((resolve) => {
    if (!chrome.notifications?.getPermissionLevel) return resolve('unknown');
    try {
      chrome.notifications.getPermissionLevel((level) => {
        if (chrome.runtime.lastError) return resolve('unknown');
        resolve(level || 'unknown');
      });
    } catch (_) {
      resolve('unknown');
    }
  });
}

async function openOrFocusPortalMode(mode) {
  const targetUrl = PORTAL_MODE_URLS[mode] || PORTAL_MODE_URLS.bhasma_aarti;
  try {
    chrome.action?.setBadgeText({ text: '' });
  } catch (_) {}
  try {
    const tabs = await chrome.tabs.query({ url: ['https://www.shrimahakaleshwar.mp.gov.in/*', 'https://shrimahakaleshwar.mp.gov.in/*'] });
    const exactTab = tabs.find((t) => detectPortalServiceFromUrl(t.url) === mode);
    const chosen = exactTab || tabs[0];
    if (chosen?.id) {
      if (!exactTab) {
        await chrome.tabs.update(chosen.id, { url: targetUrl, active: true });
      } else {
        await chrome.tabs.update(chosen.id, { active: true });
      }
      if (chosen.windowId) {
        await chrome.windows.update(chosen.windowId, { focused: true }).catch(() => {});
      }
      return chosen.id;
    }
    const created = await chrome.tabs.create({ url: targetUrl, active: true });
    if (created?.windowId) {
      await chrome.windows.update(created.windowId, { focused: true }).catch(() => {});
    }
    return created?.id || null;
  } catch (_) {
    return null;
  }
}

async function triggerAartiReminder(mode, { isTest = false } = {}) {
  const targetMode = TIMED_WINDOWS[mode] ? mode : 'bhasma_aarti';
  const win = TIMED_WINDOWS[targetMode];
  const label = MODE_LABELS[targetMode] || 'Aarti Booking';
  const ap = win.openHour >= 12 ? 'PM' : 'AM';
  const openLabel = `${win.openHour % 12 || 12}:${String(win.openMinute).padStart(2, '0')} ${ap} IST`;
  const notifId = `mahakal-rem-${targetMode}-${Date.now()}`;

  try {
    chrome.action?.setBadgeBackgroundColor({ color: '#dc2626' });
    chrome.action?.setBadgeText({ text: '5m' });
    chrome.alarms?.create('mahakal-badge-clear', { delayInMinutes: 5 });
  } catch (_) {}

  const permLevel = await getNotificationPermissionLevel();
  const baseNotif = {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('assets/icon-128.png'),
    title: `${isTest ? '[Test] ' : ''}${label} opens in 5 min (${openLabel})`,
    message: 'Verify portal login & arm Auto-Reload + Auto-Fill before the rush starts!',
    priority: 2,
  };
  let notifRes = await createDesktopNotification(notifId, {
    ...baseNotif,
    requireInteraction: true,
    buttons: [
      { title: `Open ${label}` },
      { title: 'Dismiss' },
    ],
  });
  if (!notifRes.ok && chrome.notifications?.create) {
    notifRes = await createDesktopNotification(`${notifId}-b`, baseNotif);
  }

  let widgetTabsUpdated = 0;
  try {
    const portalTabs = await chrome.tabs.query({
      url: ['https://www.shrimahakaleshwar.mp.gov.in/*', 'https://shrimahakaleshwar.mp.gov.in/*'],
    });
    const watcher = await getWatcher();
    const targetTabs = [...portalTabs];
    if (isTest && targetTabs.length === 0) {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab?.id && /^https?:\/\//i.test(activeTab.url || '')) {
        targetTabs.push(activeTab);
      }
    }
    for (const tab of targetTabs) {
      if (!tab?.id) continue;
      const tabMode = detectPortalServiceFromUrl(tab.url) || targetMode;
      const tabWin = TIMED_WINDOWS[tabMode] || win;
      try {
        await injectTimerWidget(tab.id, {
          enabled: true,
          forceShow: true,
          isTimed: true,
          mode: tabMode,
          label: MODE_LABELS[tabMode] || label,
          targetHour: tabWin.openHour,
          targetMinute: tabWin.openMinute,
          targetSecond: tabWin.openSecond || 0,
          closeHour: tabWin.closeHour,
          closeMinute: tabWin.closeMinute,
          autoReload: Boolean(watcher.autoReload),
          autoFill: Boolean(watcher.autoFill),
          autoContinue: Boolean(watcher.autoContinue),
          reminderAlert: true,
          reminderMode: targetMode,
          reminderLabel: label,
          reminderIsTest: isTest,
        });
        widgetTabsUpdated += 1;
      } catch (_) {}
    }
  } catch (_) {}

  return {
    ok: true,
    notifOk: Boolean(notifRes.ok),
    notifError: notifRes.ok ? '' : (notifRes.error || ''),
    notifPermission: permLevel,
    widgetTabsUpdated,
  };
}

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm?.name) return;
    if (alarm.name === 'mahakal-badge-clear') {
      try { chrome.action?.setBadgeText({ text: '' }); } catch (_) {}
      return;
    }
    if (alarm.name.startsWith('mahakal-reminder-')) {
      const mode = alarm.name.replace('mahakal-reminder-', '');
      getReminders().then((rems) => {
        if (rems[mode]) triggerAartiReminder(mode, { isTest: false }).catch(() => {});
      });
    }
  });
}

if (chrome.notifications) {
  const extractModeFromNotifId = (id) => {
    const m = String(id || '').match(/^mahakal-rem-(bhasma_aarti|sandhya_aarti|shayan_aarti)-/);
    return m ? m[1] : 'bhasma_aarti';
  };
  chrome.notifications.onClicked.addListener((notifId) => {
    if (!String(notifId || '').startsWith('mahakal-rem-')) return;
    chrome.notifications.clear(notifId);
    openOrFocusPortalMode(extractModeFromNotifId(notifId));
  });
  chrome.notifications.onButtonClicked.addListener((notifId, btnIdx) => {
    if (!String(notifId || '').startsWith('mahakal-rem-')) return;
    chrome.notifications.clear(notifId);
    if (btnIdx === 0) {
      openOrFocusPortalMode(extractModeFromNotifId(notifId));
    } else {
      try { chrome.action?.setBadgeText({ text: '' }); } catch (_) {}
    }
  });
}

chrome.runtime.onInstalled?.addListener(() => {
  syncReminderAlarms().catch(() => {});
});
chrome.runtime.onStartup?.addListener(() => {
  syncReminderAlarms().catch(() => {});
});

function clearPendingReload(tabId) {
  const existing = pendingReloadTimers.get(tabId);
  if (existing) {
    clearTimeout(existing);
    pendingReloadTimers.delete(tabId);
  }
}

async function inspectTabLiveStatus(tabId) {
  const exec = await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    func: () => {
      const isVis = (el) => {
        if (!el) return false;
        const s = window.getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const cleanText = (el) => String(el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
      const firstVisibleText = (selector) => {
        for (const el of document.querySelectorAll(selector)) {
          if (!isVis(el)) continue;
          const t = cleanText(el);
          if (t) return t;
        }
        return '';
      };

      const isLoading = Boolean(document.querySelector('.global-loader-overlay'));
      const dangerAlert = firstVisibleText('.alert-danger, .alert.alert-danger, .global-alert.alert-error, .alert-error, [class*="alert-danger"]');
      const rawSuccess = firstVisibleText('.alert-success, .alert.alert-success');
      let infoAlert = firstVisibleText('.alert-warning, .alert-info');
      let quotaFullAlert = '';
      let closedWindowAlert = '';
      let isRestricted = false;

      for (const el of document.querySelectorAll('.alert-danger, .alert-error, .alert-success, .alert-warning, .global-alert, p, strong, h5, h6')) {
        if (!isVis(el)) continue;
        const t = cleanText(el);
        if (!t || t.length > 260) continue;
        if (!quotaFullAlert && /quota\s+(?:for\s+.*?)?is\s+now\s+full|booking\s+slots\s+are\s+full|quota\s+not\s+available|slot\s+not\s+available/i.test(t)) {
          quotaFullAlert = t;
        }
        if (!closedWindowAlert && /today's\s+booking\s+is\s+now\s+closed|booking\s+is\s+now\s+closed/i.test(t)) {
          closedWindowAlert = t;
        }
        if (/restricted\s+for\s+booking|date\s+is\s+restricted/i.test(t)) {
          isRestricted = true;
        }
      }

      const successAlert = quotaFullAlert && rawSuccess && rawSuccess.toLowerCase().includes('is now full')
        ? ''
        : rawSuccess;

      if (!infoAlert) {
        for (const p of document.querySelectorAll('p, h5, h6, div.alert')) {
          if (!isVis(p)) continue;
          const t = cleanText(p);
          if (t.length >= 15 && t.length <= 220 && /(will be open on|will start from|booking is closed|booking is now closed|booking is not allowed|slots are full|restricted for booking|booking opens at|booking window)/i.test(t)) {
            infoAlert = t;
            break;
          }
        }
      }

      let dateText = '';
      for (const el of document.querySelectorAll('h5, h6, p, div, span')) {
        if (!isVis(el)) continue;
        const t = cleanText(el);
        if (/^date of (?:visit|booking)\s*:/i.test(t) && t.length <= 80) {
          dateText = t;
          break;
        }
      }

      const hasForm = Array.from(
        document.querySelectorAll('select[formcontrolname="no_of_persons"], .visitor_row, form select, form input:not([type="hidden"])')
      ).some(isVis);

      const isReviewScreen = Boolean(
        !hasForm && Array.from(document.querySelectorAll('.box_round.darshan_dtl')).some(isVis)
      );

      let isLoggedIn = true;
      try {
        isLoggedIn = Boolean(localStorage.getItem('authToken') || localStorage.getItem('auth_token'));
      } catch (_) {}

      let quotaApiSettled = false;
      try {
        quotaApiSettled = performance
          .getEntriesByType('resource')
          .some((e) => /bhasmarti_limit_check|check_aarti_quota/i.test(e.name || ''));
      } catch (_) {}

      return {
        ok: true,
        hasForm,
        isReviewScreen,
        isLoggedIn,
        isLoading,
        quotaApiSettled,
        quotaFullAlert,
        closedWindowAlert,
        isRestricted,
        dangerAlert,
        successAlert,
        infoAlert,
        dateText,
      };
    },
  });
  return exec?.[0]?.result || { ok: false };
}

function computeSoldOutForDay(mode, status, win = null) {
  if (!status || status.hasForm) return false;
  if (status.closedWindowAlert) return true;
  if (!isTimedService(mode)) return false;
  const w = win || getWindowStateIst(mode);
  if (w.isBeforeOpen || w.isOpeningRush) return false;
  if (!w.isOpen) return true;
  return Boolean(status.quotaFullAlert);
}

async function injectApiMonitor(tabId) {
  return chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    world: 'MAIN',
    func: () => {
      if (window.__mkApiMonitorInstalled) return;
      window.__mkApiMonitorInstalled = true;

      const API_HOST_RE = /prod-api\.mahakal\.brainabove\.net/i;
      const ENDPOINT_RULES = [
        { re: /bhasmarti_limit_check/i, label: 'Quota Check', critical: true },
        { re: /bhasmarti_general_limit_check/i, label: 'Advance Dates', critical: true },
        { re: /check_aarti_quota/i, label: 'Aarti Quota', critical: true },
        { re: /general_darshan_slots/i, label: 'Darshan Slots', critical: true },
        { re: /available_rooms/i, label: 'Room Check', critical: true },
        { re: /dharmashala_list/i, label: 'Dharmshalas', critical: false },
        { re: /id_proof_types/i, label: 'ID Types', critical: false },
        { re: /relations/i, label: 'Relations', critical: false },
        { re: /restricted_dates/i, label: 'Restricted Dates', critical: false },
        { re: /\/countries\b/i, label: 'Countries', critical: false },
        { re: /\/states\b/i, label: 'States', critical: false },
        { re: /\/cities\b/i, label: 'Cities', critical: false },
        { re: /add_image/i, label: 'Photo Upload', critical: true },
        { re: /(?:bhasmarti_bookings|advance_bhasmarti_bookings|visitors\/v2|dharmshala_booking|aarti_bookings)/i, label: 'Booking Submit', critical: true },
        { re: /(?:payment_gateways|make_payment|verify_payment|visitor_payment)/i, label: 'Payment API', critical: true },
        { re: /(?:send_otp|verify_otp_and_login|login_with_password)/i, label: 'Login / OTP', critical: true },
      ];

      const classifyApi = (url) => {
        const s = String(url || '');
        for (const r of ENDPOINT_RULES) {
          if (r.re.test(s)) return { label: r.label, critical: r.critical };
        }
        try {
          const u = new URL(s, location.origin);
          const seg = u.pathname.split('/').filter(Boolean).pop() || 'API';
          return { label: seg.slice(0, 22), critical: false };
        } catch (_) {
          return { label: 'API Call', critical: false };
        }
      };

      const pending = [];
      const recent = [];
      let seq = 0;

      const publish = () => {
        try {
          document.documentElement.dataset.mkApiState = JSON.stringify({
            pending: pending.map((p) => ({ id: p.id, label: p.label, critical: p.critical, startedAt: p.startedAt })),
            recent: recent.slice(-5),
            updatedAt: Date.now(),
          });
        } catch (_) {}
      };

      // Seed any API calls that already completed before this monitor attached
      try {
        const entries = performance.getEntriesByType('resource') || [];
        for (const e of entries) {
          if (!API_HOST_RE.test(e.name || '')) continue;
          const info = classifyApi(e.name);
          const status = Number(e.responseStatus || 200);
          recent.push({
            label: info.label,
            critical: info.critical,
            status,
            ok: status >= 200 && status < 400,
            durationMs: Math.round(e.duration || 0),
            endedAt: Date.now(),
          });
        }
      } catch (_) {}
      publish();

      const startReq = (url, method = 'GET') => {
        if (!API_HOST_RE.test(String(url || ''))) return null;
        const info = classifyApi(url);
        const item = {
          id: ++seq,
          method: String(method || 'GET').toUpperCase(),
          label: info.label,
          critical: info.critical,
          startedAt: Date.now(),
        };
        pending.push(item);
        publish();
        return item;
      };

      const endReq = (item, status) => {
        if (!item) return;
        const idx = pending.findIndex((p) => p.id === item.id);
        if (idx >= 0) pending.splice(idx, 1);
        const code = Number(status || 0);
        recent.push({
          label: item.label,
          critical: item.critical,
          status: code,
          ok: code >= 200 && code < 400,
          durationMs: Math.max(0, Date.now() - item.startedAt),
          endedAt: Date.now(),
        });
        if (recent.length > 8) recent.splice(0, recent.length - 8);
        publish();
      };

      try {
        const origOpen = XMLHttpRequest.prototype.open;
        const origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function (method, url) {
          try {
            this.__mkReqUrl = url;
            this.__mkReqMethod = method;
          } catch (_) {}
          return origOpen.apply(this, arguments);
        };
        XMLHttpRequest.prototype.send = function () {
          let item = null;
          try {
            item = startReq(this.__mkReqUrl, this.__mkReqMethod);
            if (item) {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                endReq(item, this.status || 0);
              };
              this.addEventListener('loadend', finish, { once: true });
              this.addEventListener('abort', finish, { once: true });
              this.addEventListener('error', finish, { once: true });
            }
          } catch (_) {}
          return origSend.apply(this, arguments);
        };
      } catch (_) {}

      try {
        const origFetch = window.fetch;
        if (typeof origFetch === 'function') {
          window.fetch = function (input, init) {
            let item = null;
            try {
              const url = typeof input === 'string' ? input : input?.url;
              const method = init?.method || (typeof input !== 'string' ? input?.method : 'GET');
              item = startReq(url, method);
            } catch (_) {}
            const p = origFetch.apply(this, arguments);
            if (!item) return p;
            return p.then(
              (res) => {
                endReq(item, res?.status || 200);
                return res;
              },
              (err) => {
                endReq(item, 0);
                throw err;
              }
            );
          };
        }
      } catch (_) {}
    },
  });
}

async function injectTimerWidget(tabId, cfg) {
  let totalDevotees = 0;
  let maxAllowed = getMaxPersonsForMode(cfg.mode || 'bhasma_aarti');
  let selectedCount = 0;
  let initialBatch = -1;

  if (cfg.enabled) {
    try {
      const vault = await loadVault();
      const devotees = vault.devotees || [];
      totalDevotees = devotees.length;
      const selSet = new Set(vault.selectedIds || []);
      const validSel = devotees.filter((d) => selSet.has(d.id)).slice(0, maxAllowed);
      selectedCount = validSel.length > 0 ? validSel.length : Math.min(maxAllowed, totalDevotees);
      if (totalDevotees > maxAllowed && validSel.length > 0) {
        const firstIdx = devotees.findIndex((d) => d.id === validSel[0].id);
        if (firstIdx >= 0) initialBatch = Math.floor(firstIdx / maxAllowed);
      } else if (totalDevotees > maxAllowed) {
        initialBatch = 0;
      }
    } catch (_) {}
  }

  // Ensure passive MAIN-world API monitor is attached so live backend queries appear in the widget
  if (cfg.enabled) {
    injectApiMonitor(tabId).catch(() => {});
  }

  // Never block widget injection or retry scheduling on a slow 3.5s clock sync under 8 AM rush.
  if (cfg.isTimed !== false && (!cachedClockSync.ok || Date.now() - cachedClockSync.checkedAt >= 60000)) {
    syncTempleServerClock(false).catch(() => {});
  }
  const clockSync = cachedClockSync;
  const effectiveClockOffsetMs = getEffectiveServerOffsetMs();
  const reminders = await getReminders();
  const reminderEnabled = Boolean(reminders[cfg.mode]);
  const reminderTimeLabel = getReminderClockLabel(cfg.mode);

  return chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    args: [{
      enabled: Boolean(cfg.enabled),
      forceShow: Boolean(cfg.forceShow),
      hasForm: Boolean(cfg.hasForm),
      isTimed: cfg.isTimed !== false,
      mode: String(cfg.mode || 'bhasma_aarti'),
      label: String(cfg.label || MODE_LABELS[cfg.mode] || 'Tatkal Bhasma Aarti'),
      targetHour: Number(cfg.targetHour ?? 8),
      targetMinute: Number(cfg.targetMinute ?? 0),
      targetSecond: Number(cfg.targetSecond ?? 0),
      closeHour: Number(cfg.closeHour ?? 24),
      closeMinute: Number(cfg.closeMinute ?? 0),
      autoReload: Boolean(cfg.autoReload),
      autoFill: Boolean(cfg.autoFill ?? cfg.autoFillAndContinue),
      autoContinue: Boolean(cfg.autoContinue ?? cfg.autoFillAndContinue),
      statusBanner: String(cfg.statusBanner || ''),
      retrying: Boolean(cfg.retrying),
      clockOffsetMs: Number(clockSync?.offsetMs || 0),
      effectiveClockOffsetMs: Number(effectiveClockOffsetMs || 0),
      reminderEnabled,
      reminderTimeLabel,
      reminderAlert: Boolean(cfg.reminderAlert),
      reminderMode: String(cfg.reminderMode || cfg.mode || 'bhasma_aarti'),
      reminderLabel: String(cfg.reminderLabel || cfg.label || MODE_LABELS[cfg.mode] || 'Tatkal Bhasma Aarti'),
      reminderIsTest: Boolean(cfg.reminderIsTest),
      totalDevotees,
      maxAllowed,
      selectedCount,
      initialBatch,
    }],
    func: (cfg) => {
      const WIDGET_ID = 'mahakal-opening-timer';
      const existing = document.getElementById(WIDGET_ID);

      if (window.__mahakalTimerInterval) {
        clearInterval(window.__mahakalTimerInterval);
        window.__mahakalTimerInterval = null;
      }

      if (!cfg.enabled) {
        if (existing) existing.remove();
        return;
      }

      if (cfg.forceShow || (window.__mahakalWidgetDismissedMode && window.__mahakalWidgetDismissedMode !== cfg.mode)) {
        window.__mahakalWidgetDismissedMode = null;
      }
      if (!cfg.forceShow && window.__mahakalWidgetDismissedMode === cfg.mode) {
        return;
      }

      const getIstNow = (offsetMs = 0) => {
        const nowMs = Date.now() + offsetMs;
        const ist = new Date(nowMs + 5.5 * 3600 * 1000);
        return {
          h: ist.getUTCHours(),
          m: ist.getUTCMinutes(),
          s: ist.getUTCSeconds(),
          secsOfDay: ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds(),
        };
      };
      const fmtClock = (h, m, s) => {
        const ap = h >= 12 ? 'PM' : 'AM';
        const hh = String(h % 12 || 12).padStart(2, '0');
        return `${hh}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')} ${ap} IST`;
      };
      const fmtRemaining = (remSec) => {
        const total = Math.max(0, Math.ceil(remSec));
        const hh = Math.floor(total / 3600);
        const mm = Math.floor((total % 3600) / 60);
        const ss = total % 60;
        return hh > 0
          ? `${String(hh).padStart(2, '0')}h ${String(mm).padStart(2, '0')}m ${String(ss).padStart(2, '0')}s`
          : `${String(mm).padStart(2, '0')}m ${String(ss).padStart(2, '0')}s`;
      };

      const widget = existing || document.createElement('div');
      widget.id = WIDGET_ID;
      Object.assign(widget.style, {
        position: 'fixed',
        bottom: '18px',
        right: '18px',
        zIndex: '2147483647',
        background: '#2b090d',
        color: '#fef3c7',
        border: `2px solid ${cfg.hasForm ? '#10b981' : cfg.retrying ? '#fb923c' : '#f59e0b'}`,
        borderRadius: '12px',
        padding: '10px 12px',
        fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
        boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)',
        minWidth: '280px',
        maxWidth: '335px',
      });

      let batchHtml = '';
      if (cfg.totalDevotees > cfg.maxAllowed) {
        const totalBatches = Math.ceil(cfg.totalDevotees / cfg.maxAllowed);
        const btns = [];
        for (let b = 0; b < totalBatches; b++) {
          const start = b * cfg.maxAllowed + 1;
          const end = Math.min(cfg.totalDevotees, (b + 1) * cfg.maxAllowed);
          const isAct = b === (cfg.initialBatch >= 0 ? cfg.initialBatch : 0);
          btns.push(
            `<button type="button" class="mk-batch-btn" data-batch="${b}" style="background:${isAct ? '#f59e0b' : '#461016'};color:${isAct ? '#1c1917' : '#fde68a'};border:1px solid #f59e0b;border-radius:6px;padding:2px 7px;font-size:10.5px;font-weight:800;cursor:pointer;">B${b + 1} (${start}-${end})</button>`
          );
        }
        batchHtml = `<div id="mkBatchRow" style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-bottom:7px;">${btns.join('')}</div>`;
      }

      const fillCountLabel = cfg.selectedCount > 0 ? ` (${cfg.selectedCount})` : '';
      const remTimeSuffix = cfg.reminderTimeLabel ? ` (${cfg.reminderTimeLabel})` : '';
      const remSameMode = cfg.reminderMode === cfg.mode;
      const remActionLabel = remSameMode
        ? '⚡ Arm Auto-Reload'
        : `Open ${cfg.reminderLabel} ↗`;

      widget.innerHTML = `
        <div id="mkReminderBanner" style="display:${cfg.reminderAlert ? 'flex' : 'none'};flex-direction:column;gap:5px;background:linear-gradient(135deg,#f59e0b,#ea580c);color:#1c1917;border-radius:8px;padding:7px 9px;margin-bottom:7px;box-shadow:0 0 0 2px rgba(253,224,71,0.55);">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <span style="font-size:11.5px;font-weight:900;">🔔 ${cfg.reminderIsTest ? 'TEST ' : ''}5-MIN BOOKING REMINDER!</span>
            <button id="mkReminderDismiss" type="button" style="background:rgba(28,25,23,0.16);border:none;color:#1c1917;border-radius:5px;padding:1px 6px;font-size:11px;font-weight:800;cursor:pointer;">✕</button>
          </div>
          <div id="mkReminderText" style="font-size:10.5px;font-weight:700;line-height:1.3;">${cfg.reminderLabel} opens in ~5 min — verify portal login &amp; ready your devotees!</div>
          <div style="display:flex;justify-content:flex-end;gap:6px;">
            <button id="mkReminderActionBtn" type="button" style="background:#1c1917;color:#fef3c7;border:none;border-radius:6px;padding:4px 9px;font-size:10.5px;font-weight:800;cursor:pointer;">${remActionLabel}</button>
          </div>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">
          <span style="font-size:11.5px;font-weight:800;color:#fde68a;">🔱 ${cfg.label}</span>
          <button id="mkTimerClose" type="button" aria-label="Close timer" style="background:none;border:none;color:#fde68a;font-size:13px;cursor:pointer;padding:0 2px;">✕</button>
        </div>
        <div id="mkTimerValue" style="font-size:15.5px;font-weight:800;font-variant-numeric:tabular-nums;color:${cfg.hasForm ? '#6ee7b7' : '#ffffff'};margin-bottom:2px;">--m --s</div>
        <div id="mkTimerSub" style="font-size:10.5px;color:#fcd34d;font-variant-numeric:tabular-nums;margin-bottom:6px;">IST --:--:--</div>
        <div id="mkApiMonitor" style="font-size:10.5px;line-height:1.35;font-variant-numeric:tabular-nums;background:rgba(0,0,0,0.28);border:1px solid rgba(245,158,11,0.35);border-radius:7px;padding:5px 7px;margin-bottom:7px;color:#fde68a;">● Watching portal APIs...</div>
        ${batchHtml}
        <div style="display:flex;flex-direction:column;gap:4px;margin-bottom:8px;">
          <label style="display:${cfg.isTimed ? 'inline-flex' : 'none'};align-items:center;gap:5px;font-size:11px;font-weight:600;color:#fde68a;cursor:pointer;" title="Show reminder notification &amp; widget alert 5 minutes before opening time">
            <input id="mkTimerReminder" type="checkbox" ${cfg.reminderEnabled ? 'checked' : ''} style="accent-color:#f59e0b;cursor:pointer;" />
            <span>🔔 5m Reminder Alert${remTimeSuffix}</span>
          </label>
          <label style="display:${cfg.isTimed ? 'inline-flex' : 'none'};align-items:center;gap:5px;font-size:11px;font-weight:600;color:#fef3c7;cursor:pointer;">
            <input id="mkTimerAutoReload" type="checkbox" ${cfg.autoReload ? 'checked' : ''} style="accent-color:#f59e0b;cursor:pointer;" />
            <span>Auto-reload (Open Time &amp; Quota Full)</span>
          </label>
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
            <label style="display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;color:#fef3c7;cursor:pointer;" title="Auto-fill form automatically when it opens">
              <input id="mkTimerAutoFill" type="checkbox" ${cfg.autoFill ? 'checked' : ''} style="accent-color:#10b981;cursor:pointer;" />
              <span>Auto-Fill</span>
            </label>
            <label style="display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;color:#fef3c7;cursor:pointer;" title="Click Continue automatically after filling &amp; photo upload">
              <input id="mkTimerAutoContinue" type="checkbox" ${cfg.autoContinue ? 'checked' : ''} style="accent-color:#f59e0b;cursor:pointer;" />
              <span>Auto-Continue</span>
            </label>
          </div>
        </div>
        <div style="display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;">
          <button id="mkTimerStopBtn" type="button" style="background:#7f1d1d;color:#fecaca;border:1px solid #ef4444;border-radius:7px;padding:5px 9px;font-size:11px;font-weight:700;cursor:pointer;display:${cfg.retrying ? 'inline-block' : 'none'};">■ Stop</button>
          <button id="mkTimerReloadBtn" type="button" style="background:#f59e0b;color:#1c1917;border:none;border-radius:7px;padding:5px 9px;font-size:11px;font-weight:800;cursor:pointer;">↻ Reload</button>
          <button id="mkTimerFillBtn" type="button" style="background:#10b981;color:#052e16;border:none;border-radius:7px;padding:5px 11px;font-size:11.5px;font-weight:800;cursor:pointer;">⚡ Auto Fill${fillCountLabel}</button>
        </div>
      `;
      if (!existing) document.body.appendChild(widget);

      const remBanner = widget.querySelector('#mkReminderBanner');
      const remDismissBtn = widget.querySelector('#mkReminderDismiss');
      const remActionBtn = widget.querySelector('#mkReminderActionBtn');
      const chkReminder = widget.querySelector('#mkTimerReminder');
      const valEl = widget.querySelector('#mkTimerValue');
      const subEl = widget.querySelector('#mkTimerSub');
      const apiEl = widget.querySelector('#mkApiMonitor');
      const chkReload = widget.querySelector('#mkTimerAutoReload');
      const chkAutoFill = widget.querySelector('#mkTimerAutoFill');
      const chkContinue = widget.querySelector('#mkTimerAutoContinue');
      const stopBtn = widget.querySelector('#mkTimerStopBtn');
      const reloadBtn = widget.querySelector('#mkTimerReloadBtn');
      const fillBtn = widget.querySelector('#mkTimerFillBtn');
      const closeBtn = widget.querySelector('#mkTimerClose');

      const playReminderChime = () => {
        try {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return;
          const ctx = new AC();
          const playTone = (freq, startOffset, dur) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.value = freq;
            gain.gain.setValueAtTime(0.001, ctx.currentTime + startOffset);
            gain.gain.exponentialRampToValueAtTime(0.14, ctx.currentTime + startOffset + 0.03);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + startOffset + dur);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(ctx.currentTime + startOffset);
            osc.stop(ctx.currentTime + startOffset + dur + 0.02);
          };
          playTone(880, 0, 0.35);
          playTone(1174.66, 0.22, 0.55);
          setTimeout(() => ctx.close().catch(() => {}), 1000);
        } catch (_) {}
      };

      let reminderDismissed = false;
      if (cfg.reminderAlert) {
        playReminderChime();
      }

      remDismissBtn?.addEventListener('click', () => {
        reminderDismissed = true;
        if (remBanner) remBanner.style.display = 'none';
      });

      remActionBtn?.addEventListener('click', () => {
        if (remSameMode) {
          chkReload.checked = true;
          chkAutoFill.checked = true;
          pushWatcherUpdate(true);
          if (remBanner) remBanner.style.display = 'none';
          reminderDismissed = true;
        } else {
          chrome.runtime.sendMessage({ type: 'OPEN_PORTAL_MODE', mode: cfg.reminderMode }, () => {
            void chrome.runtime.lastError;
          });
        }
      });

      chkReminder?.addEventListener('change', () => {
        chrome.runtime.sendMessage(
          { type: 'SET_AARTI_REMINDER', mode: cfg.mode, enabled: chkReminder.checked },
          () => { void chrome.runtime.lastError; }
        );
      });

      let activeBatchIdx = cfg.initialBatch >= 0 ? cfg.initialBatch : null;
      const updateFillBtnText = () => {
        const suffix = chkContinue.checked ? ' + Continue' : '';
        if (activeBatchIdx === null) {
          fillBtn.textContent = `⚡ Auto Fill${fillCountLabel}${suffix}`;
        } else {
          const start = activeBatchIdx * cfg.maxAllowed + 1;
          const end = Math.min(cfg.totalDevotees, (activeBatchIdx + 1) * cfg.maxAllowed);
          fillBtn.textContent = `⚡ Auto Fill (${end - start + 1})${suffix}`;
        }
      };
      updateFillBtnText();

      widget.querySelectorAll('.mk-batch-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeBatchIdx = Number(btn.dataset.batch);
          widget.querySelectorAll('.mk-batch-btn').forEach((b) => {
            const act = Number(b.dataset.batch) === activeBatchIdx;
            b.style.background = act ? '#f59e0b' : '#461016';
            b.style.color = act ? '#1c1917' : '#fde68a';
          });
          updateFillBtnText();
          chrome.runtime.sendMessage(
            { type: 'SET_ACTIVE_BATCH', mode: cfg.mode, batchIndex: activeBatchIdx },
            () => {
              void chrome.runtime.lastError;
            }
          );
        });
      });

      const pushWatcherUpdate = (armed, onDone) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (typeof onDone === 'function') onDone();
        };
        if (typeof onDone === 'function') setTimeout(finish, 180);
        chrome.runtime.sendMessage({
          type: 'SET_AUTO_WATCHER',
          armed,
          mode: cfg.mode,
          autoReload: chkReload.checked,
          autoFill: chkAutoFill.checked,
          autoContinue: chkContinue.checked,
          skipImmediate: true,
        }, () => {
          void chrome.runtime.lastError;
          finish();
        });
      };

      chkReload.addEventListener('change', () => pushWatcherUpdate(chkReload.checked));
      chkAutoFill.addEventListener('change', () => pushWatcherUpdate(chkReload.checked));
      chkContinue.addEventListener('change', () => {
        updateFillBtnText();
        pushWatcherUpdate(chkReload.checked);
      });

      stopBtn.addEventListener('click', () => {
        chkReload.checked = false;
        pushWatcherUpdate(false);
        stopBtn.style.display = 'none';
        valEl.textContent = 'Auto-reload paused';
        valEl.style.color = '#fde68a';
      });

      reloadBtn.addEventListener('click', () => window.location.reload());

      let customFeedback = '';
      fillBtn.addEventListener('click', () => {
        fillBtn.disabled = true;
        fillBtn.textContent = '⚡ Filling...';
        chrome.runtime.sendMessage(
          {
            type: 'FILL_FROM_WIDGET',
            mode: cfg.mode,
            batchIndex: activeBatchIdx,
            autoContinue: chkContinue.checked,
          },
          (res) => {
            fillBtn.disabled = false;
            updateFillBtnText();
            if (chrome.runtime.lastError || !res?.ok) {
              customFeedback = `⚠ ${res?.error || chrome.runtime.lastError?.message || 'Fill failed'}`;
              valEl.textContent = customFeedback;
              valEl.style.color = '#fca5a5';
            } else {
              customFeedback = res.continueClicked
                ? `✅ Filled ${res.filledDevotees || ''} & Clicked Continue!`
                : `✅ Filled ${res.filledDevotees || 0} devotee(s)!`;
              valEl.textContent = customFeedback;
              valEl.style.color = '#6ee7b7';
            }
          }
        );
      });

      closeBtn.addEventListener('click', () => {
        window.__mahakalWidgetDismissedMode = cfg.mode;
        if (window.__mahakalTimerInterval) clearInterval(window.__mahakalTimerInterval);
        pushWatcherUpdate(false);
        widget.remove();
      });

      const targetSecs = cfg.targetHour * 3600 + cfg.targetMinute * 60 + cfg.targetSecond;
      const closeSecs = cfg.closeHour * 3600 + cfg.closeMinute * 60;
      let triggeredOpenReload = false;
      let inPageChimed = Boolean(cfg.reminderAlert);

      const renderApiMonitor = (syncedSecsOfDay) => {
        if (!apiEl) return;
        let state = null;
        try {
          const raw = document.documentElement.dataset.mkApiState;
          if (raw) state = JSON.parse(raw);
        } catch (_) {}

        const pending = Array.isArray(state?.pending) ? [...state.pending] : [];
        const recent = Array.isArray(state?.recent) ? state.recent : [];

        // Fallback if Angular fired /bhasmarti_limit_check at ~114ms before injectApiMonitor attached:
        // only infer pending if this page load actually happened at/after opening time (8:00 AM IST).
        if (
          pending.length === 0 &&
          cfg.mode === 'bhasma_aarti' &&
          syncedSecsOfDay >= targetSecs &&
          syncedSecsOfDay < closeSecs &&
          !cfg.hasForm
        ) {
          const loadMs = Number(performance.timeOrigin || 0);
          const loadIst = loadMs ? new Date(loadMs + 5.5 * 3600 * 1000) : null;
          const loadSecsOfDay = loadIst
            ? loadIst.getUTCHours() * 3600 + loadIst.getUTCMinutes() * 60 + loadIst.getUTCSeconds()
            : syncedSecsOfDay;
          const loadedAtOrAfterOpen = loadSecsOfDay >= targetSecs && loadSecsOfDay < closeSecs;
          const withinInitialWindow = !loadMs || Date.now() - loadMs < 20000;

          let settled = recent.some((r) => /quota check/i.test(r.label || ''));
          if (!settled) {
            try {
              settled = performance
                .getEntriesByType('resource')
                .some((e) => /bhasmarti_limit_check/i.test(e.name || ''));
            } catch (_) {}
          }
          const hasErr = Boolean(document.querySelector('.global-alert.alert-error, .alert-danger'));
          const hasLiveForm = Boolean(document.querySelector('select[formcontrolname="no_of_persons"], .visitor_row'));
          if (loadedAtOrAfterOpen && withinInitialWindow && !settled && !hasErr && !hasLiveForm) {
            pending.push({
              label: 'Quota Check',
              critical: true,
              startedAt: Math.round(loadMs || Date.now()),
            });
          }
        }

        if (pending.length > 0) {
          const focus = pending.find((p) => p.critical) || pending[0];
          const sec = ((Date.now() - (focus.startedAt || Date.now())) / 1000).toFixed(1);
          const extra = pending.length > 1 ? ` (+${pending.length - 1})` : '';
          apiEl.style.background = 'rgba(120, 53, 15, 0.72)';
          apiEl.style.borderColor = '#fb923c';
          apiEl.style.color = '#ffedd5';
          apiEl.textContent = focus.critical
            ? `⏳ ${focus.label} (${sec}s)${extra} — Wait, don't reload!`
            : `⏳ ${focus.label} (${sec}s)${extra}`;
          if (reloadBtn && focus.critical) {
            reloadBtn.textContent = `⏳ Wait (${sec}s)`;
            reloadBtn.title = 'Backend request in progress — wait before reloading';
            reloadBtn.style.background = '#78350f';
            reloadBtn.style.color = '#fde68a';
            reloadBtn.style.border = '1px solid #f59e0b';
          }
          return;
        }

        if (reloadBtn) {
          reloadBtn.textContent = '↻ Reload';
          reloadBtn.title = 'Reload portal page';
          reloadBtn.style.background = '#f59e0b';
          reloadBtn.style.color = '#1c1917';
          reloadBtn.style.border = 'none';
        }

        apiEl.style.background = 'rgba(0,0,0,0.28)';
        apiEl.style.borderColor = 'rgba(245,158,11,0.35)';
        if (recent.length > 0) {
          const chips = recent.slice(-3).map((r) => {
            const icon = r.ok ? '✓' : '✕';
            const dur = r.durationMs >= 1000 ? `${(r.durationMs / 1000).toFixed(1)}s` : `${r.durationMs}ms`;
            return `${icon} ${r.label} ${dur}`;
          });
          const allOk = recent.slice(-3).every((r) => r.ok);
          apiEl.style.color = allOk ? '#a7f3d0' : '#fca5a5';
          apiEl.textContent = chips.join(' · ');
        } else {
          apiEl.style.color = '#fde68a';
          apiEl.textContent =
            cfg.isTimed && syncedSecsOfDay < targetSecs
              ? '● Idle — quota check runs at open time'
              : '● Idle — no active backend request';
        }
      };

      const tick = () => {
        const now = getIstNow(0);
        const syncedNow = getIstNow(cfg.effectiveClockOffsetMs || 0);
        const diff = targetSecs - syncedNow.secsOfDay;
        renderApiMonitor(syncedNow.secsOfDay);
        if (cfg.isTimed && chkReminder?.checked && !reminderDismissed && diff > 0 && diff <= 300) {
          if (remBanner && remBanner.style.display === 'none') {
            remBanner.style.display = 'flex';
            if (!inPageChimed) {
              inPageChimed = true;
              playReminderChime();
            }
          }
        }

        const driftSec = Math.round((cfg.clockOffsetMs || 0) / 1000);
        const driftWarn = Math.abs(driftSec) >= 2
          ? ` · ⚠ PC ${driftSec > 0 ? `${driftSec}s behind` : `${Math.abs(driftSec)}s ahead`}`
          : '';
        subEl.textContent = cfg.isTimed
          ? `${fmtClock(now.h, now.m, now.s)} · Opens ${fmtClock(cfg.targetHour, cfg.targetMinute, cfg.targetSecond).replace(' IST', '')}${driftWarn}`
          : `${fmtClock(now.h, now.m, now.s)} · Max ${cfg.maxAllowed} persons`;

        if (customFeedback) return;

        if (cfg.statusBanner) {
          valEl.textContent = cfg.statusBanner;
          valEl.style.color = cfg.hasForm ? '#6ee7b7' : cfg.retrying ? '#fdba74' : '#ffffff';
          return;
        }

        if (cfg.hasForm) {
          valEl.textContent = '● Form Open — Ready to Fill!';
          valEl.style.color = '#6ee7b7';
          return;
        }

        if (diff > 0) {
          valEl.textContent = `Opens in ${fmtRemaining(diff)}`;
          valEl.style.color = '#ffffff';
        } else if (syncedNow.secsOfDay >= closeSecs) {
          const nextDiff = 24 * 3600 - syncedNow.secsOfDay + targetSecs;
          valEl.textContent = `Next opens in ${fmtRemaining(nextDiff)}`;
          valEl.style.color = '#ffffff';
        } else {
          valEl.textContent = '● OPEN NOW — Reload Page!';
          valEl.style.color = '#6ee7b7';
          widget.style.borderColor = '#10b981';
          if (chkReload.checked && !triggeredOpenReload && diff <= 0 && diff > -15) {
            triggeredOpenReload = true;
            pushWatcherUpdate(true, () => window.location.reload());
          }
        }
      };

      tick();
      window.__mahakalTimerInterval = setInterval(tick, 50);
    },
  });
}

async function evaluateAndHandleArmedTab(tabId) {
  clearPendingReload(tabId);
  const myGen = (tabEvalGeneration.get(tabId) || 0) + 1;
  tabEvalGeneration.set(tabId, myGen);
  const myLoadSeq = tabLoadSeq.get(tabId) || 0;
  const isStale = () => tabEvalGeneration.get(tabId) !== myGen || (tabLoadSeq.get(tabId) || 0) !== myLoadSeq;

  const watcher = await getWatcher();
  if (isStale()) return;

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    if (watcher.tabId === tabId) await setWatcher({ armed: false, tabId: null });
    return;
  }
  if (isStale()) return;

  const url = tab?.url || '';
  if (!isWidgetSupportedRoute(url)) {
    if (watcher.armed && watcher.tabId === tabId) {
      await setWatcher({ armed: false });
    }
    if (!isStale()) {
      await injectTimerWidget(tabId, { enabled: false }).catch(() => {});
    }
    return;
  }

  const routeMode = detectPortalServiceFromUrl(url) || watcher.mode || 'bhasma_aarti';
  const isTimed = isTimedService(routeMode);
  const win = isTimed ? getWindowStateIst(routeMode) : null;
  const isArmedHere = Boolean(watcher.armed && watcher.tabId === tabId);
  const currentLoadKey = `${url}#${myLoadSeq}`;

  // Wait for Angular loader OR async quota APIs (/bhasmarti_limit_check, /check_aarti_quota) to respond.
  // Under 8 AM rush, /bhasmarti_limit_check commonly takes 5.5s-9s with NO .global-loader-overlay:
  //  - Check performance.getEntriesByType('resource') (quotaApiSettled) so we NEVER abort an in-flight request.
  //  - Once /bhasmarti_limit_check settles, allow a brief grace window (~720ms) for async AES-GCM decrypt & DOM mount,
  //    or break immediately as soon as hasForm or dangerAlert appears!
  let status = await inspectTabLiveStatus(tabId);
  if (isStale()) return;

  const pollMs = win?.isOpeningRush ? 120 : 250;
  const maxPolls = win?.isOpeningRush ? 115 : 10;
  let postSettlePolls = 0;
  let shownWaitingBanner = false;

  for (let i = 0; i < maxPolls && !status?.hasForm && !status?.isReviewScreen; i++) {
    const waitingForLoader = Boolean(status?.isLoading);
    const waitingForQuotaApi = Boolean(
      isTimed &&
      win?.isOpen &&
      !status?.isRestricted &&
      !status?.closedWindowAlert &&
      (routeMode === 'bhasma_aarti'
        ? !status?.dangerAlert && (!status?.quotaApiSettled || postSettlePolls < 6)
        : !status?.dangerAlert && !status?.quotaFullAlert)
    );
    if (!waitingForLoader && !waitingForQuotaApi) break;
    if (status?.quotaApiSettled) postSettlePolls++;

    if (!shownWaitingBanner && i === 0 && win?.isOpen) {
      shownWaitingBanner = true;
      await injectTimerWidget(tabId, {
        enabled: true,
        mode: routeMode,
        targetHour: win.openHour,
        targetMinute: win.openMinute,
        closeHour: win.closeHour,
        closeMinute: win.closeMinute,
        autoReload: Boolean(isArmedHere && watcher.autoReload),
        autoFill: watcher.autoFill,
        autoContinue: watcher.autoContinue,
        statusBanner: '⏳ Checking portal quota — wait...',
        retrying: Boolean(isArmedHere && watcher.autoReload),
      }).catch(() => {});
      if (isStale()) return;
    }

    await new Promise((r) => setTimeout(r, pollMs));
    if (isStale()) return;
    status = await inspectTabLiveStatus(tabId);
    if (isStale()) return;
  }

  const soldOutForDay = computeSoldOutForDay(routeMode, status, win);
  status = { ...status, soldOutForDay };
  const latest = await getWatcher();
  if (isStale()) return;
  const stillArmed = Boolean(isArmedHere && latest.armed && latest.tabId === tabId);
  const alreadyFilledThisLoad = autoFilledLoadKeys.get(tabId) === currentLoadKey;
  const shouldAutoFillNow = Boolean(latest.autoFill && !alreadyFilledThisLoad);

  if (!isTimed) {
    if (stillArmed) await setWatcher({ armed: false });
    let banner = alreadyFilledThisLoad
      ? (autoFilledBanners.get(tabId) || `✅ Auto-Filled!`)
      : (status?.hasForm
        ? `● ${MODE_LABELS[routeMode] || 'Form'} Ready — Click ⚡ Auto Fill!`
        : `● Pick Date / Slot → ⚡ Auto Fill`);
    if (status?.hasForm && shouldAutoFillNow) {
      autoFilledLoadKeys.set(tabId, currentLoadKey);
      const fillRes = await runFillFromVault(tabId, { mode: routeMode, autoContinue: Boolean(latest.autoContinue) });
      if (isStale()) return;
      if (fillRes?.ok) {
        banner = fillRes.continueClicked
          ? `✅ Filled ${fillRes.filledDevotees || ''} & Clicked Continue!`
          : `✅ Auto-Filled ${fillRes.filledDevotees || 0} devotee(s)! Click Continue.`;
        autoFilledBanners.set(tabId, banner);
      }
    }
    if (isStale()) return;
    await injectTimerWidget(tabId, {
      enabled: true,
      isTimed: false,
      hasForm: Boolean(status?.hasForm),
      mode: routeMode,
      autoReload: false,
      autoFill: latest.autoFill,
      autoContinue: latest.autoContinue,
      statusBanner: banner,
      retrying: false,
    });
    return;
  }

  if (status?.hasForm && !status?.quotaFullAlert) {
    if (stillArmed) await setWatcher({ armed: false });
    let banner = alreadyFilledThisLoad
      ? (autoFilledBanners.get(tabId) || '✅ Auto-Filled!')
      : '● Form Open — Click ⚡ Auto Fill!';
    if (shouldAutoFillNow) {
      autoFilledLoadKeys.set(tabId, currentLoadKey);
      const fillRes = await runFillFromVault(tabId, { mode: routeMode, autoContinue: Boolean(latest.autoContinue) });
      if (isStale()) return;
      if (fillRes?.ok) {
        banner = fillRes.continueClicked
          ? `✅ Filled ${fillRes.filledDevotees || ''} & Clicked Continue!`
          : `✅ Auto-Filled ${fillRes.filledDevotees || 0} devotee(s)! Click Continue.`;
        autoFilledBanners.set(tabId, banner);
      }
    }
    if (isStale()) return;
    await injectTimerWidget(tabId, {
      enabled: true,
      hasForm: true,
      mode: routeMode,
      targetHour: win.openHour,
      targetMinute: win.openMinute,
      closeHour: win.closeHour,
      closeMinute: win.closeMinute,
      autoReload: false,
      autoFill: latest.autoFill,
      autoContinue: latest.autoContinue,
      statusBanner: banner,
      retrying: false,
    });
    return;
  }

  if (!stillArmed) {
    await injectTimerWidget(tabId, {
      enabled: true,
      mode: routeMode,
      targetHour: win.openHour,
      targetMinute: win.openMinute,
      closeHour: win.closeHour,
      closeMinute: win.closeMinute,
      autoReload: false,
      autoFill: latest.autoFill,
      autoContinue: latest.autoContinue,
      statusBanner: status?.isRestricted
        ? '✕ Date restricted on portal'
        : status?.soldOutForDay
          ? '✕ Quota full for today · Opens tomorrow'
          : (win.isOpen && status?.quotaFullAlert ? '✕ Quota full on page — check Auto-reload' : ''),
      retrying: false,
    });
    return;
  }

  if (status?.isRestricted || status?.soldOutForDay) {
    await setWatcher({ armed: false });
    if (isStale()) return;
    await injectTimerWidget(tabId, {
      enabled: true,
      mode: routeMode,
      targetHour: win.openHour,
      targetMinute: win.openMinute,
      closeHour: win.closeHour,
      closeMinute: win.closeMinute,
      autoReload: false,
      autoFill: latest.autoFill,
      autoContinue: latest.autoContinue,
      statusBanner: status?.isRestricted
        ? '✕ Date restricted on portal'
        : '✕ Quota full for today · Opens tomorrow',
      retrying: false,
    });
    return;
  }

  const shouldRetry = Boolean(latest.autoReload && win.isOpeningRush && !status?.hasForm && !status?.isReviewScreen);
  if (shouldRetry) {
    const retryDelayMs = win.isUltraRush ? 600 : win.isCriticalRush ? 1000 : (latest.retryMs || 1800);
    const delayLabel = retryDelayMs < 1000 ? `${retryDelayMs}ms` : `${(retryDelayMs / 1000).toFixed(retryDelayMs % 1000 ? 1 : 0)}s`;
    const banner = status?.quotaFullAlert
      ? `⏳ Quota full — retrying in ${delayLabel}...`
      : `⏳ Waiting for form — reloading in ${delayLabel}...`;
    await injectTimerWidget(tabId, {
      enabled: true,
      mode: routeMode,
      targetHour: win.openHour,
      targetMinute: win.openMinute,
      closeHour: win.closeHour,
      closeMinute: win.closeMinute,
      autoReload: true,
      autoFill: latest.autoFill,
      autoContinue: latest.autoContinue,
      statusBanner: banner,
      retrying: true,
    });
    if (isStale()) return;

    clearPendingReload(tabId);
    const timer = setTimeout(async () => {
      pendingReloadTimers.delete(tabId);
      if (isStale()) return;
      const curr = await getWatcher();
      if (isStale() || !curr.armed || curr.tabId !== tabId || !curr.autoReload) return;
      try {
        const currTab = await chrome.tabs.get(tabId);
        if (isStale()) return;
        if (isReloadableBookingRoute(currTab?.url)) {
          const preCheck = await inspectTabLiveStatus(tabId).catch(() => null);
          if (isStale()) return;
          if (preCheck?.hasForm || preCheck?.isReviewScreen) {
            evaluateAndHandleArmedTab(tabId).catch(() => {});
            return;
          }
          await chrome.tabs.reload(tabId);
        } else {
          await setWatcher({ armed: false });
        }
      } catch (_) {}
    }, retryDelayMs);
    pendingReloadTimers.set(tabId, timer);
  } else {
    const waitingOutsideRush = Boolean(latest.autoReload && win.isOpen && !win.isOpeningRush);
    if (waitingOutsideRush) {
      await setWatcher({ armed: false });
    }
    if (isStale()) return;
    await injectTimerWidget(tabId, {
      enabled: true,
      mode: routeMode,
      targetHour: win.openHour,
      targetMinute: win.openMinute,
      closeHour: win.closeHour,
      closeMinute: win.closeMinute,
      autoReload: win.isBeforeOpen ? latest.autoReload : false,
      autoFill: latest.autoFill,
      autoContinue: latest.autoContinue,
      statusBanner: waitingOutsideRush ? '✕ Opening rush ended · Next opens tomorrow' : '',
      retrying: false,
    });
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    const nextSeq = (tabLoadSeq.get(tabId) || 0) + 1;
    tabLoadSeq.set(tabId, nextSeq);
    tabEvalGeneration.set(tabId, (tabEvalGeneration.get(tabId) || 0) + 1);
    clearPendingReload(tabId);
    // Attach passive API monitor early so ngOnInit requests (e.g. /bhasmarti_limit_check at ~114ms) are visible live in the widget
    const url = changeInfo.url || tab?.url || '';
    const mode = detectPortalServiceFromUrl(url);
    if (mode) {
      injectApiMonitor(tabId).catch(() => {});
    }
    // During timed Aarti opening rush, Angular often renders the booking form BEFORE slow external scripts
    // (Razorpay, Google Fonts, GA) fire status==='complete'. Probe early at 450ms to shave 1-2s!
    if (mode && isTimedService(mode) && getWindowStateIst(mode).isOpeningRush) {
      setTimeout(() => {
        if ((tabLoadSeq.get(tabId) || 0) !== nextSeq) return;
        inspectTabLiveStatus(tabId)
          .then((st) => {
            if ((tabLoadSeq.get(tabId) || 0) === nextSeq && st?.hasForm) {
              evaluateAndHandleArmedTab(tabId).catch(() => {});
            }
          })
          .catch(() => {});
      }, 450);
    }
  }

  if (changeInfo.url) {
    const nextSeq = (tabLoadSeq.get(tabId) || 0) + 1;
    const urlGen = (tabEvalGeneration.get(tabId) || 0) + 1;
    tabLoadSeq.set(tabId, nextSeq);
    tabEvalGeneration.set(tabId, urlGen);
    clearPendingReload(tabId);
    if (!isReloadableBookingRoute(changeInfo.url)) {
      getWatcher().then((w) => {
        if (w.armed && w.tabId === tabId) setWatcher({ armed: false });
      });
    }
    if (isWidgetSupportedRoute(changeInfo.url)) {
      setTimeout(() => {
        if ((tabLoadSeq.get(tabId) || 0) === nextSeq && tabEvalGeneration.get(tabId) === urlGen) {
          evaluateAndHandleArmedTab(tabId).catch(() => {});
        }
      }, 320);
    } else {
      injectTimerWidget(tabId, { enabled: false }).catch(() => {});
    }
    return;
  }

  if (changeInfo.status === 'complete') {
    evaluateAndHandleArmedTab(tabId).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  clearPendingReload(tabId);
  tabLoadSeq.delete(tabId);
  tabEvalGeneration.delete(tabId);
  autoFilledLoadKeys.delete(tabId);
  autoFilledBanners.delete(tabId);
  _dropCdpHold(tabId); // a closed tab can't be detached
  _cdpChains.delete(tabId); // release per-tab CDP serialize chain
  const watcher = await getWatcher();
  if (watcher.tabId === tabId) {
    await setWatcher({ armed: false, tabId: null });
  }
});

chrome.runtime.onUpdateAvailable.addListener((details) => {
  console.log('[MahakalAutofill] Update available:', details?.version);
});

async function injectAndRun(tabId, message) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    files: ['content/mahakal-autofill.js'],
  });
  return chrome.tabs.sendMessage(tabId, message);
}

function mainWorldSetField(selector, value, isSelect) {
  try {
    const el = document.querySelector(selector);
    if (!el) return { ok: false, reason: 'not_found' };
    el.focus();

    if (isSelect && el.tagName === 'SELECT') {
      const opts = Array.from(el.options || []);
      const idx = opts.findIndex((o) => o.value === value);
      if (idx >= 0) {
        opts[idx].selected = true;
        el.selectedIndex = idx;
      }
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      let insertedNatively = false;
      const isTextEditable =
        el.tagName === 'TEXTAREA' ||
        (el.tagName === 'INPUT' && !/^(date|time|month|week|color|range|checkbox|radio|file)$/i.test(el.type || 'text'));
      if (isTextEditable && typeof document.execCommand === 'function') {
        try {
          if (typeof el.select === 'function') el.select();
          const ok = document.execCommand('insertText', false, String(value));
          if (ok && String(el.value) === String(value)) {
            insertedNatively = true;
          }
        } catch (_) {}
      }
      if (!insertedNatively) {
        const proto = el.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement?.prototype
          : window.HTMLInputElement?.prototype;
        const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        try {
          el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: String(value) }));
        } catch (_) {
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    const reactPropsKey = Object.getOwnPropertyNames(el).find((k) => k.startsWith('__reactProps$'));
    if (reactPropsKey && el[reactPropsKey]) {
      const rp = el[reactPropsKey];
      const synth = {
        target: el,
        currentTarget: el,
        bubbles: true,
        cancelable: true,
        preventDefault() {},
        stopPropagation() {},
        persist() {},
      };
      if (typeof rp.onChange === 'function') rp.onChange(synth);
      if (typeof rp.onBlur === 'function') rp.onBlur(synth);
    }

    const isModernAngular = Boolean(document.querySelector('app-root, [ng-version]'));
    if (!isModernAngular && window.angular && typeof window.angular.element === 'function') {
      try {
        const ngEl = window.angular.element(el);
        ngEl.triggerHandler('input');
        ngEl.triggerHandler('change');
        const scope = ngEl.scope && ngEl.scope();
        if (scope && !scope.$$phase && scope.$root && !scope.$root.$$phase) {
          scope.$apply();
        }
      } catch (_) {}
    } else if (!isModernAngular && window.jQuery) {
      try {
        window.jQuery(el).trigger('input').trigger('change');
      } catch (_) {}
    }
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    return { ok: true, applied: true, valueAfter: el.value };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  // ─── CDP trusted click (routes through chrome.debugger) ────────────────
  if (msg.type === 'TRUSTED_CLICK') {
    (async () => {
      const tabId = sender?.tab?.id;
      if (!tabId) return sendResponse({ ok: false, error: 'no_sender_tab' });
      try {
        await trustedClick(tabId, msg.selector);
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true;
  }
  // ───────────────────────────────────────────────────────────────────────

  // ─── CDP trusted typing (routes through chrome.debugger) ───────────────
  if (msg.type === 'TRUSTED_TYPE') {
    (async () => {
      const tabId = sender?.tab?.id;
      if (!tabId) return sendResponse({ ok: false, error: 'no_sender_tab' });
      try {
        await trustedType(tabId, msg.selector, msg.text, { mode: msg.mode });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true;
  }
  // ───────────────────────────────────────────────────────────────────────

  // ─── CDP session hold for one whole fill run ─────────────────────────
  if (msg.type === 'CDP_BEGIN' || msg.type === 'CDP_END') {
    (async () => {
      const tabId = sender?.tab?.id;
      if (!tabId) return sendResponse({ ok: false, error: 'no_sender_tab' });
      try {
        if (msg.type === 'CDP_BEGIN') await cdpBeginHold(tabId);
        else await cdpEndHold(tabId);
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true;
  }
  // ───────────────────────────────────────────────────────────────────────

  // ─── CDP trusted <select> selection (routes through chrome.debugger) ────
  if (msg.type === 'TRUSTED_SELECT') {
    (async () => {
      const tabId = sender?.tab?.id;
      if (!tabId) return sendResponse({ ok: false, error: 'no_sender_tab' });
      try {
        const res = await trustedSelect(tabId, msg.selector, msg.optionIndex);
        sendResponse({ ok: true, value: res?.value ?? null });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true;
  }
  // ───────────────────────────────────────────────────────────────────────

  if (msg.type === 'RUN_AUTOFILL_ACTION') {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.id) {
          return sendResponse({ ok: false, error: 'No active browser tab found.' });
        }
        const urlStr = tab.url || '';
        let hostname = '';
        try {
          hostname = new URL(urlStr).hostname;
        } catch (_) {}
        if (
          !msg.allowAnyPage &&
          hostname &&
          !PORTAL_HOST_PATTERN.test(hostname) &&
          hostname !== 'localhost' &&
          hostname !== '127.0.0.1'
        ) {
          return sendResponse({
            ok: false,
            wrongSite: true,
            error: 'Please open shrimahakaleshwar.mp.gov.in booking form first.',
          });
        }
        const result = await injectAndRun(tab.id, msg.payload);
        sendResponse(result || { ok: false, error: 'No response from booking page.' });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Could not access this page. Reload the tab and try again.' });
      }
    })();
    return true;
  }

  if (msg.type === 'FETCH_SHEEGHRA_SLOTS') {
    (async () => {
      const isoDate = String(msg.date || '').trim();
      const slashDate = isoDate.replace(/-/g, '/');
      if (!/^\d{4}\/\d{2}\/\d{2}$/.test(slashDate)) {
        return sendResponse({ ok: false, error: 'Please choose a valid date.' });
      }
      const apiUrl = `https://prod-api.mahakal.brainabove.net/public/api/v1/general_darshan_slots?date=${encodeURIComponent(slashDate)}`;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(apiUrl, { signal: controller.signal, cache: 'no-store' });
        clearTimeout(timer);
        if (res.ok) {
          const json = await res.json();
          return sendResponse({ ok: true, date: isoDate, slots: Array.isArray(json?.data) ? json.data : [] });
        }
      } catch (_) {}
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id && /shrimahakaleshwar\.mp\.gov\.in/i.test(tab.url || '')) {
          const exec = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            args: [apiUrl],
            func: async (u) => {
              const r = await fetch(u, { cache: 'no-store' });
              if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
              const j = await r.json();
              return { ok: true, slots: Array.isArray(j?.data) ? j.data : [] };
            },
          });
          const out = exec?.[0]?.result;
          if (out?.ok) return sendResponse({ ok: true, date: isoDate, slots: out.slots });
        }
      } catch (_) {}
      return sendResponse({ ok: false, error: 'Open shrimahakaleshwar.mp.gov.in and click Refresh to load live slots.' });
    })();
    return true;
  }

  if (msg.type === 'FETCH_RESTRICTED_DATES') {
    (async () => {
      const apiUrl = 'https://prod-api.mahakal.brainabove.net/public/api/v1/restricted_dates';
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 7000);
        const res = await fetch(apiUrl, { signal: controller.signal, cache: 'no-store' });
        clearTimeout(timer);
        if (res.ok) {
          const json = await res.json();
          return sendResponse({ ok: true, dates: Array.isArray(json?.data) ? json.data : [] });
        }
      } catch (_) {}
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id && /shrimahakaleshwar\.mp\.gov\.in/i.test(tab.url || '')) {
          const exec = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            args: [apiUrl],
            func: async (u) => {
              const r = await fetch(u, { cache: 'no-store' });
              if (!r.ok) return { ok: false };
              const j = await r.json();
              return { ok: true, dates: Array.isArray(j?.data) ? j.data : [] };
            },
          });
          const out = exec?.[0]?.result;
          if (out?.ok) return sendResponse({ ok: true, dates: out.dates });
        }
      } catch (_) {}
      return sendResponse({ ok: false, dates: [] });
    })();
    return true;
  }

  if (msg.type === 'FETCH_ADVANCE_BHASMA_DATES') {
    (async () => {
      const startDate = String(msg.startDate || '').trim();
      const endDate = String(msg.endDate || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return sendResponse({ ok: false, error: 'Invalid date range.' });
      }
      const apiUrl = `https://prod-api.mahakal.brainabove.net/public/api/v1/bhasmarti_general_limit_check?start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}`;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(apiUrl, { signal: controller.signal, cache: 'no-store' });
        clearTimeout(timer);
        if (res.ok) {
          const json = await res.json();
          return sendResponse({ ok: true, days: Array.isArray(json?.data) ? json.data : [] });
        }
      } catch (_) {}
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id && /shrimahakaleshwar\.mp\.gov\.in/i.test(tab.url || '')) {
          const exec = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            args: [apiUrl],
            func: async (u) => {
              const r = await fetch(u, { cache: 'no-store' });
              if (!r.ok) return { ok: false };
              const j = await r.json();
              return { ok: true, days: Array.isArray(j?.data) ? j.data : [] };
            },
          });
          const out = exec?.[0]?.result;
          if (out?.ok) return sendResponse({ ok: true, days: out.days });
        }
      } catch (_) {}
      return sendResponse({ ok: false, days: [] });
    })();
    return true;
  }

  if (msg.type === 'FETCH_DHARMASHALA_AVAILABILITY') {
    (async () => {
      const checkIn = String(msg.checkIn || '').trim();
      const checkOut = String(msg.checkOut || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(checkIn) || !/^\d{4}-\d{2}-\d{2}$/.test(checkOut)) {
        return sendResponse({ ok: false, error: 'Please select valid Check-in and Check-out dates.' });
      }
      const noOfDays = Math.max(1, Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86400000));
      const base = 'https://prod-api.mahakal.brainabove.net/public/api/v1';
      const fetchPublicJson = async (url) => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
          clearTimeout(timer);
          if (res.ok) return await res.json();
        } catch (_) {}
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (tab?.id && /shrimahakaleshwar\.mp\.gov\.in/i.test(tab.url || '')) {
            const exec = await chrome.scripting.executeScript({
              target: { tabId: tab.id },
              args: [url],
              func: async (u) => {
                const r = await fetch(u, { cache: 'no-store' });
                return r.ok ? await r.json() : null;
              },
            });
            return exec?.[0]?.result || null;
          }
        } catch (_) {}
        return null;
      };

      const listJson = await fetchPublicJson(`${base}/dharmashala_list`);
      const dharmshalas = Array.isArray(listJson?.data) ? listJson.data : [];
      if (dharmshalas.length === 0) {
        return sendResponse({ ok: false, error: 'Could not reach Dharmshala list endpoint.' });
      }

      const results = await Promise.all(
        dharmshalas.slice(0, 8).map(async (dh) => {
          const roomJson = await fetchPublicJson(
            `${base}/available_rooms?dharmshala_id=${encodeURIComponent(dh.id)}&from_date=${encodeURIComponent(checkIn)}&to_date=${encodeURIComponent(checkOut)}&no_of_days=${noOfDays}`
          );
          const rooms = Array.isArray(roomJson?.data) ? roomJson.data : [];
          const bookable = rooms.filter((r) => r.is_booking_available && Number(r.max_available_rooms || 0) > 0);
          const minCharge = bookable.length > 0
            ? Math.min(...bookable.map((r) => Number(r.charges || 0)).filter((n) => n > 0))
            : null;
          return {
            id: dh.id,
            name: dh.dharmshala_name || dh.name || `Dharmshala #${dh.id}`,
            rooms,
            bookableCount: bookable.length,
            totalRoomsAvailable: bookable.reduce((s, r) => s + Number(r.max_available_rooms || 0), 0),
            minCharge: Number.isFinite(minCharge) ? minCharge : null,
          };
        })
      );

      return sendResponse({ ok: true, checkIn, checkOut, noOfDays, results });
    })();
    return true;
  }

  if (msg.type === 'RELOAD_ACTIVE_PORTAL_TAB') {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id || !PORTAL_HOST_PATTERN.test(new URL(tab.url || 'https://invalid').hostname)) {
          return sendResponse({ ok: false, error: 'Active tab is not a Mahakaleshwar portal page.' });
        }
        await chrome.tabs.reload(tab.id);
        return sendResponse({ ok: true });
      } catch (err) {
        return sendResponse({ ok: false, error: err?.message || 'Failed to reload tab.' });
      }
    })();
    return true;
  }

  if (msg.type === 'GET_AARTI_REMINDERS') {
    (async () => {
      const reminders = await getReminders();
      sendResponse({ ok: true, reminders });
    })();
    return true;
  }

  if (msg.type === 'SET_AARTI_REMINDER') {
    (async () => {
      try {
        const mode = TIMED_WINDOWS[msg.mode] ? msg.mode : 'bhasma_aarti';
        const reminders = await setReminders({ [mode]: Boolean(msg.enabled) });
        sendResponse({ ok: true, reminders });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Failed to update reminder.' });
      }
    })();
    return true;
  }

  if (msg.type === 'TEST_AARTI_REMINDER') {
    (async () => {
      try {
        const mode = TIMED_WINDOWS[msg.mode] ? msg.mode : 'bhasma_aarti';
        const res = await triggerAartiReminder(mode, { isTest: true });
        sendResponse(res || { ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Failed to trigger reminder.' });
      }
    })();
    return true;
  }

  if (msg.type === 'OPEN_PORTAL_MODE') {
    (async () => {
      await openOrFocusPortalMode(msg.mode || 'bhasma_aarti');
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'GET_SERVER_CLOCK_SYNC') {
    (async () => {
      const sync = await syncTempleServerClock(Boolean(msg.force));
      sendResponse(sync);
    })();
    return true;
  }

  if (msg.type === 'GET_AUTO_WATCHER') {
    (async () => {
      const w = await getWatcher();
      sendResponse({ ok: true, watcher: w });
    })();
    return true;
  }

  if (msg.type === 'SET_AUTO_WATCHER') {
    (async () => {
      try {
        const tabId = msg.tabId || sender?.tab?.id || (await chrome.tabs.query({ active: true, currentWindow: true }))?.[0]?.id || null;
        if (tabId) clearPendingReload(tabId);
        const next = await setWatcher({
          armed: Boolean(msg.armed && tabId),
          tabId,
          mode: msg.mode || 'bhasma_aarti',
          autoReload: Boolean(msg.autoReload),
          autoFill: Boolean(msg.autoFill ?? msg.autoFillAndContinue),
          autoContinue: Boolean(msg.autoContinue ?? msg.autoFillAndContinue),
        });
        if (!msg.skipImmediate && next.armed && tabId) {
          evaluateAndHandleArmedTab(tabId).catch(() => {});
        }
        sendResponse({ ok: true, watcher: next });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Failed to update watcher.' });
      }
    })();
    return true;
  }

  if (msg.type === 'FILL_FROM_WIDGET') {
    (async () => {
      try {
        const tabId = sender?.tab?.id || (await chrome.tabs.query({ active: true, currentWindow: true }))?.[0]?.id;
        if (!tabId) return sendResponse({ ok: false, error: 'No active portal tab.' });
        const result = await runFillFromVault(tabId, {
          mode: msg.mode || 'bhasma_aarti',
          batchIndex: typeof msg.batchIndex === 'number' ? msg.batchIndex : null,
          autoContinue: Boolean(msg.autoContinue),
        });
        sendResponse(result || { ok: false, error: 'No response from page.' });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Fill failed.' });
      }
    })();
    return true;
  }

  if (msg.type === 'SET_ACTIVE_BATCH') {
    (async () => {
      try {
        let vault = await loadVault();
        const mode = msg.mode || vault.bookingMode || 'bhasma_aarti';
        const maxAllowed = mode === 'sheeghra_darshan' || mode === 'dharmshala' ? 6 : 5;
        const devotees = vault.devotees || [];
        const totalBatches = Math.max(1, Math.ceil(devotees.length / maxAllowed));
        const batchIdx = Math.max(0, Math.min(totalBatches - 1, Number(msg.batchIndex || 0)));
        const slice = devotees.slice(batchIdx * maxAllowed, (batchIdx + 1) * maxAllowed);
        vault.selectedIds = slice.map((d) => d.id);
        vault = await saveVault(vault);
        sendResponse({ ok: true, batchIndex: batchIdx, selectedIds: vault.selectedIds });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Failed to sync batch.' });
      }
    })();
    return true;
  }

  if (msg.type === 'SYNC_PAGE_TIMER') {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id || !PORTAL_HOST_PATTERN.test(new URL(tab.url || 'https://invalid').hostname)) {
          return sendResponse({ ok: false });
        }
        await injectTimerWidget(tab.id, {
          enabled: Boolean(msg.enabled),
          forceShow: true,
          isTimed: msg.isTimed !== false,
          hasForm: Boolean(msg.hasForm),
          mode: msg.mode || 'bhasma_aarti',
          label: msg.label || 'Tatkal Bhasma Aarti',
          targetHour: msg.targetHour ?? 8,
          targetMinute: msg.targetMinute ?? 0,
          targetSecond: msg.targetSecond ?? 0,
          closeHour: msg.closeHour ?? 24,
          closeMinute: msg.closeMinute ?? 0,
          autoReload: Boolean(msg.autoReload),
          autoFill: Boolean(msg.autoFill ?? msg.autoFillAndContinue),
          autoContinue: Boolean(msg.autoContinue ?? msg.autoFillAndContinue),
          statusBanner: msg.statusBanner || '',
          retrying: Boolean(msg.retrying),
        });
        return sendResponse({ ok: true });
      } catch (_) {
        return sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'READ_LIVE_PAGE_STATUS') {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id || !PORTAL_HOST_PATTERN.test(new URL(tab.url || 'https://invalid').hostname)) {
          return sendResponse({ ok: false });
        }
        const status = await inspectTabLiveStatus(tab.id);
        const mode = detectPortalServiceFromUrl(tab.url);
        const soldOutForDay = computeSoldOutForDay(mode, status);
        return sendResponse({ ...status, soldOutForDay });
      } catch (_) {
        return sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'MAIN_WORLD_SET_FIELD') {
    const tabId = sender?.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, reason: 'no_tab' });
      return;
    }
    chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: mainWorldSetField,
      args: [msg.selector, msg.value ?? '', Boolean(msg.isSelect)],
    })
      .then((res) => sendResponse(res?.[0]?.result || { ok: false, reason: 'empty_result' }))
      .catch((err) => sendResponse({ ok: false, reason: String(err) }));
    return true;
  }
});