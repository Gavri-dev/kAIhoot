/* ================================================================
 * kAIhoot Mobile - runtime shim
 * Bridges the Chrome-extension code to a userscript environment:
 *   - chrome.storage.*  -> GM_setValue / GM_getValue
 *   - chrome.runtime / chrome.tabs messaging -> an in-page bus
 *   - fetch(OpenAI)     -> GM_xmlhttpRequest (bypasses page CORS)
 *   - page WebSocket    -> hook injected into the page world (see build.mjs)
 * Everything here lives in the OUTER userscript scope so both the
 * engine block and the content block can see it.
 * ================================================================ */

// KA_VERSION is injected by the build, kept in step with the extension manifest.
const KA_DEFAULTS = {
  highlightOption: true,
  autoClickOption: true,
  pinHighlightOption: true,
  pinAutoClickOption: false,
  answerDelay: 0,
  silentMode: false,
  openaiModel: 'gpt-6.2-sol',
  openaiVisionModel: 'gpt-6.2-sol'
};

/* ---- GM value helpers (work with both GM.* promise API and GM_* sync API) ---- */
function gmGetRaw(key) {
  try { if (typeof GM !== 'undefined' && GM && GM.getValue) return Promise.resolve(GM.getValue(key)); } catch (e) {}
  try { return Promise.resolve(typeof GM_getValue !== 'undefined' ? GM_getValue(key) : undefined); } catch (e) { return Promise.resolve(undefined); }
}
function gmSetRaw(key, val) {
  try { if (typeof GM !== 'undefined' && GM && GM.setValue) return Promise.resolve(GM.setValue(key, val)); } catch (e) {}
  try { if (typeof GM_setValue !== 'undefined') GM_setValue(key, val); } catch (e) {}
  return Promise.resolve();
}
function gmDelRaw(key) {
  try { if (typeof GM !== 'undefined' && GM && GM.deleteValue) return Promise.resolve(GM.deleteValue(key)); } catch (e) {}
  try { if (typeof GM_deleteValue !== 'undefined') GM_deleteValue(key); } catch (e) {}
  return Promise.resolve();
}

/* ---- fetch() replacement over GM_xmlhttpRequest (no CORS on api.openai.com) ---- */
function gmFetch(url, opts = {}) {
  const { method = 'GET', headers = {}, body = null, signal = null } = opts;
  const xhr = (typeof GM_xmlhttpRequest !== 'undefined')
    ? GM_xmlhttpRequest
    : ((typeof GM !== 'undefined' && GM && GM.xmlHttpRequest) ? GM.xmlHttpRequest : null);
  if (!xhr) return Promise.reject(new Error('GM_xmlhttpRequest is unavailable - check the userscript @grant lines.'));

  return new Promise((resolve, reject) => {
    let handle;
    const req = {
      method, url, headers, data: body, responseType: 'text',
      onload: (r) => {
        const ok = r.status >= 200 && r.status < 300;
        resolve({
          ok, status: r.status,
          json: async () => { try { return JSON.parse(r.responseText); } catch (e) { return {}; } },
          text: async () => r.responseText
        });
      },
      onerror: () => reject(new TypeError('Network request failed')),
      ontimeout: () => { const e = new Error('Request timed out'); e.name = 'AbortError'; reject(e); }
    };
    try { handle = xhr(req); } catch (e) { reject(e); return; }
    if (signal) {
      signal.addEventListener('abort', () => {
        try { if (handle && handle.abort) handle.abort(); } catch (e) {}
        const e = new Error('Aborted'); e.name = 'AbortError'; reject(e);
      });
    }
  });
}

/* ---- chrome.storage shim ---- */
const kaOnChangedListeners = [];
function kaFireChange(changes, ns) {
  for (const fn of kaOnChangedListeners) { try { fn(changes, ns); } catch (e) {} }
}
function kaMakeArea(prefix, ns) {
  return {
    async get(keys, cb) {
      let list, defaults = {};
      if (Array.isArray(keys)) list = keys;
      else if (keys == null) list = [];
      else if (typeof keys === 'string') list = [keys];
      else { defaults = keys; list = Object.keys(keys); } // object form supplies defaults, like chrome.storage
      const out = { ...defaults };
      for (const k of list) {
        const v = await gmGetRaw(prefix + k);
        if (v !== undefined && v !== null) out[k] = v;
      }
      if (typeof cb === 'function') cb(out);
      return out;
    },
    async set(obj, cb) {
      const changes = {};
      for (const k of Object.keys(obj)) { await gmSetRaw(prefix + k, obj[k]); changes[k] = { newValue: obj[k] }; }
      kaFireChange(changes, ns);
      if (typeof cb === 'function') cb();
    },
    async remove(keys, cb) {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes = {};
      for (const k of list) { await gmDelRaw(prefix + k); changes[k] = { newValue: undefined }; }
      kaFireChange(changes, ns);
      if (typeof cb === 'function') cb();
    }
  };
}
const kaSyncArea = kaMakeArea('sync:', 'sync');
const kaLocalArea = kaMakeArea('local:', 'local');
const kaStorage = {
  sync: kaSyncArea,
  local: kaLocalArea,
  onChanged: { addListener: (fn) => kaOnChangedListeners.push(fn) }
};

/* ---- in-page message bus (replaces content<->background messaging) ---- */
const kaBgListeners = [];      // "background" inbox  (the engine/router)
const kaContentListeners = []; // "content" inbox     (the DOM orchestrator)
const kaPopupListeners = [];   // live Q/A updates    (the settings panel)

function kaDeliver(listeners, msg, sender) {
  return new Promise((resolve) => {
    let done = false;
    const sendResponse = (r) => { if (!done) { done = true; resolve(r); } };
    let wantsAsync = false;
    for (const fn of listeners) {
      try { if (fn(msg, sender, sendResponse) === true) wantsAsync = true; }
      catch (e) { console.error('%c[kAIhoot]', 'color:#10b981;font-weight:bold', 'listener error', e); }
    }
    if (!wantsAsync && !done) resolve(undefined);
    else if (wantsAsync) setTimeout(() => { if (!done) { done = true; resolve(undefined); } }, 8000);
  });
}
function kaDeliverPopup(msg) {
  for (const fn of kaPopupListeners) { try { fn(msg); } catch (e) {} }
  return Promise.resolve();
}

// chrome object the CONTENT code sees.
const chromeForContent = {
  storage: kaStorage,
  runtime: {
    lastError: null,
    getURL: () => '',
    getManifest: () => ({ version: KA_VERSION }),
    sendMessage: (msg, cb) => {
      let p;
      if (msg && msg.action === 'processQuestion') p = kaDeliver(kaBgListeners, msg, { tab: { id: 1 }, frameId: 0 });
      else p = kaDeliverPopup(msg);
      if (typeof cb === 'function') p.then((r) => cb(r));
      return p;
    },
    onMessage: { addListener: (fn) => kaContentListeners.push(fn) }
  },
  tabs: {
    sendMessage: (id, msg, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = undefined; }
      const p = kaDeliver(kaContentListeners, msg, {});
      if (typeof cb === 'function') p.then((r) => cb(r));
      return p;
    }
  },
  commands: { onCommand: { addListener: () => {} } }
};

// chrome object the ENGINE/router sees (mirror image of the bus).
const chromeForEngine = {
  storage: kaStorage,
  runtime: {
    lastError: null,
    onMessage: { addListener: (fn) => kaBgListeners.push(fn) },
    sendMessage: (msg, cb) => { const p = kaDeliverPopup(msg); if (typeof cb === 'function') p.then(cb); return p; }
  },
  tabs: {
    sendMessage: (id, msg, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = undefined; }
      const p = kaDeliver(kaContentListeners, msg, {});
      if (typeof cb === 'function') p.then((r) => cb(r));
      return p;
    },
    query: (q, cb) => { if (typeof cb === 'function') cb([]); }
  },
  commands: { onCommand: { addListener: () => {} } }
};

// Small surface the settings panel talks to.
const KA = {
  version: KA_VERSION,
  defaults: KA_DEFAULTS,
  sync: kaSyncArea,
  local: kaLocalArea,
  manualAnswer: () => kaDeliver(kaContentListeners, { action: 'manualAnswer' }, {}),
  onUpdate: (fn) => kaPopupListeners.push(fn)
};

// The CONTENT code (and content-matching / content-dom-adapter / injected) all
// reference a bare `chrome`; bind it here in the outer scope. The engine block
// shadows this with chromeForEngine.
const chrome = chromeForContent;
