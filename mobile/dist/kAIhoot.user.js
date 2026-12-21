// ==UserScript==
// @name         kAIhoot Mobile
// @namespace    kaihoot.mobile
// @version      3.6.1-mobile
// @description  AI-powered Kahoot answer assistant for mobile browsers, using your own OpenAI key. Not affiliated with Kahoot!.
// @author       Gavri-dev
// @match        https://kahoot.it/*
// @match        https://*.kahoot.it/*
// @run-at       document-start
// @inject-into  content
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_setValue
// @grant        GM.setValue
// @grant        GM_getValue
// @grant        GM.getValue
// @grant        GM_deleteValue
// @grant        GM.deleteValue
// @grant        GM_registerMenuCommand
// @connect      api.openai.com
// @connect      api.github.com
// @updateURL    https://github.com/Gavri-dev/kAIhoot/releases/latest/download/kAIhoot-mobile.user.js
// @downloadURL  https://github.com/Gavri-dev/kAIhoot/releases/latest/download/kAIhoot-mobile.user.js
// ==/UserScript==

(function () {

'use strict';

const KA_VERSION = "3.6.1-mobile";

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


/* ===== engine (OpenAI + router) ===== */
(function(){
'use strict';
const chrome = chromeForEngine;
const __mods = {};
/* module: constants (core/constants.js) */
__mods.constants = (function(){
'use strict';
// Shared defaults and thresholds. Popup and service worker both import these.

const DEFAULT_MODEL = 'gpt-6.2-sol';
const DEFAULT_VISION_MODEL = 'gpt-6.2-sol';
const DEPRECATED_MODELS = new Set([
  // Legacy models retired before the GPT-6 era.
  'gpt-4o-mini', 'gpt-4o', 'gpt-3.5-turbo', 'gpt-4-turbo',
  'gpt-4', 'gpt-4-1106-preview', 'gpt-4-0125-preview',
  'gpt-4.5-preview', 'o1', 'o1-mini', 'o1-preview', 'o3-mini',
  // GPT-5 / GPT-4.1 lines retired or retiring; anyone still on these
  // auto-migrates to DEFAULT_MODEL / DEFAULT_VISION_MODEL.
  'gpt-5', 'gpt-5-mini', 'gpt-5-nano',
  'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano',
  'gpt-5.1'
]);

// Still-working models that a newer release supersedes. A stored id here is
// bumped to its successor so returning users ride the current model instead of
// being pinned to an older one. (Dead models go in DEPRECATED_MODELS above and
// fall back to the default instead.)
const MODEL_UPGRADES = {
  'gpt-6.1-sol': 'gpt-6.2-sol',
  'gpt-6-astra': 'gpt-6.2-astra'
};

// Normalize a stored model id: dead or empty -> fallback, superseded -> successor,
// otherwise keep the user's choice.
function upgradeModelId(model, fallback = DEFAULT_MODEL) {
  const normalized = String(model || '').trim().toLowerCase();
  if (!normalized || DEPRECATED_MODELS.has(normalized)) return fallback;
  return MODEL_UPGRADES[normalized] || normalized;
}

// Turn raw stored settings into the effective request settings. Normalizing the
// ids here means a request never rides a dead/superseded model even if the
// service worker's startup migration has not finished writing storage yet.
function resolveModelSettings(stored = {}) {
  return {
    model: upgradeModelId((stored.openaiModel || '').trim(), DEFAULT_MODEL),
    visionModel: upgradeModelId((stored.openaiVisionModel || '').trim(), DEFAULT_VISION_MODEL),
    fastMode: !!stored.fastMode
  };
}

// Compare version strings ("3.6.1", "v3.6.2", "3.6.1-mobile"): true when `latest`
// is newer than `current`. Used by the update checkers (popup + mobile panel).
function isUpdateAvailable(current, latest) {
  if (!String(latest || '').trim()) return false;
  const parse = v => String(v || '').trim().replace(/^v/i, '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
  const c = parse(current), l = parse(latest);
  for (let i = 0; i < Math.max(c.length, l.length); i += 1) {
    const cc = c[i] || 0, ll = l[i] || 0;
    if (ll !== cc) return ll > cc;
  }
  return false;
}

// Fast mode routes the request through OpenAI's priority service tier (lower
// latency, higher cost). Mutates and returns the request body for convenience.
function applyFastMode(body, fastMode) {
  if (fastMode && body && typeof body === 'object') body.service_tier = 'priority';
  return body;
}

const MIN_TEXT_MATCH_SCORE = 0.85;

// A "classic" (non-reasoning) model takes temperature + max_tokens + a system
// role. Everything else - gpt-5*, gpt-6*, the o-series, and anything newer - is
// a reasoning model: developer role, max_completion_tokens, reasoning_effort,
// and NO temperature/top_p (the API 400s on sampling params when effort != none).
// We allow-list the known classic families so brand-new model ids default to
// modern reasoning behavior instead of silently breaking.
const CLASSIC_MODEL_PREFIX = /^(?:gpt-4|gpt-3|text-|davinci|babbage|curie|ada)/i;

function isReasoningModel(model) {
  const name = String(model || '').trim();
  if (!name) return true;
  return !CLASSIC_MODEL_PREFIX.test(name);
}

// Reasoning-effort support differs across reasoning models: the GPT-5 family
// accepts 'minimal', but GPT-6 and newer start at 'low'. Clamp 'minimal' to the
// universally-supported 'low' for anything outside the GPT-5 family so requests
// don't 400 on an unsupported effort value.
function normalizeReasoningEffort(model, effort) {
  const name = String(model || '').trim().toLowerCase();
  if (effort === 'minimal' && !/^gpt-5/.test(name)) return 'low';
  return effort;
}

return { upgradeModelId, resolveModelSettings, isUpdateAvailable, applyFastMode, isReasoningModel, normalizeReasoningEffort, DEFAULT_MODEL, DEFAULT_VISION_MODEL, DEPRECATED_MODELS, MODEL_UPGRADES, MIN_TEXT_MATCH_SCORE };
})();
/* module: text (core/text.js) */
__mods.text = (function(){
'use strict';
// Shared text helpers. Keep in sync with the copy in content-matching.js.

// Latin letters with no canonical NFKD decomposition, so stripping combining
// marks won't ASCII-fold them. Map them explicitly (e.g. "Łódź" -> "lodz").
const LATIN_FOLD = {
  'ł': 'l', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'ß': 'ss', 'ı': 'i',
  'æ': 'ae', 'œ': 'oe', 'þ': 'th', 'ħ': 'h', 'ŋ': 'n', 'ŧ': 't', 'ĸ': 'k'
};

function normalizeText(value) {
  let text = String(value || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}+/gu, '')
    .replace(/[\u0142\u00f8\u0111\u00f0\u00df\u0131\u00e6\u0153\u00fe\u0127\u014b\u0167\u0138]/g, ch => LATIN_FOLD[ch] || ch)
    .replace(/["\u201c\u201d'`]/g, '')
    .replace(/&/g, ' and ')
    .trim();

  // Strip the obvious quiz-style prefixes, but leave initials alone.
  text = text.replace(/^[-*•]+\s+/, '');
  text = text.replace(/^(?:\(?[\p{L}]\)|\d{1,2}\))\s+/iu, '');

  return text
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortText(value, max = 60) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

// True when `needle` (as words) appears as a contiguous run inside `haystack`
// (as words): phrase containment at word boundaries. So "world war" is found in
// "second world war", but "age" is NOT found in "center stage".
function containsWordRun(haystack, needle) {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    let hit = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) { hit = false; break; }
    }
    if (hit) return true;
  }
  return false;
}

function fuzzyScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const wordsA = a.split(/\s+/).filter(Boolean);
  const wordsB = b.split(/\s+/).filter(Boolean);
  if (wordsA.length === 0 || wordsB.length === 0) return 0;

  const overlap = wordsA.filter(word => wordsB.includes(word)).length;
  const wordScore = overlap / Math.max(wordsA.length, wordsB.length);

  // A single token that shares no exact words can still be a CJK/compact
  // substring (e.g. "作業系統排程" contains "作業系統"): allow the substring boost
  // when both sides are at least 2 chars, otherwise a one-token mismatch is too
  // risky to trust.
  if (wordsA.length === 1 && wordsB.length === 1) {
    if (Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a))) {
      return Math.max(wordScore, 0.88);
    }
    return wordScore;
  }

  const phraseContained = wordsA.length >= wordsB.length
    ? containsWordRun(wordsA, wordsB)
    : containsWordRun(wordsB, wordsA);
  if (phraseContained) return Math.max(wordScore, 0.88);
  return wordScore;
}

return { normalizeText, shortText, fuzzyScore };
})();
/* module: matching (core/matching.js) */
__mods.matching = (function(){
'use strict';
const {MIN_TEXT_MATCH_SCORE} = __mods.constants;
const {fuzzyScore, normalizeText} = __mods.text;

// Answer matching and parsing. Used by the service worker (via imports) and
// mirrored in content-matching.js for the content script context.
function isImagePlaceholder(value) {
  return /^image\s*\d+$/i.test(normalizeText(value));
}

// Single-select can tolerate extra model output. Multi-select cannot.
function validateAnswerSet(currentChoices, answers, isMultiSelect = false) {
  if (!Array.isArray(currentChoices) || currentChoices.length === 0) return true;
  if (!Array.isArray(answers) || answers.length === 0) return false;

  // An answer that literally is one of the current choices is never stale. Check
  // this before normalizing, which would erase symbol-only choices like "+" or "≥".
  const rawKey = value => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const rawChoices = currentChoices.map(rawKey);
  if (answers.every(answer => rawKey(answer) && rawChoices.includes(rawKey(answer)))) return true;

  const normalizedChoices = currentChoices.map(normalizeText).filter(Boolean);
  const normalizedAnswers = answers.map(normalizeText).filter(Boolean);
  if (normalizedAnswers.length === 0) return false;

  const usedChoiceIndexes = new Set();
  let matchedCount = 0;

  for (const answer of normalizedAnswers) {
    if (isImagePlaceholder(answer)) {
      const imageIdx = normalizedChoices.findIndex(
        (choice, idx) => !usedChoiceIndexes.has(idx) && /^image\s*\d+$/i.test(choice)
      );
      if (imageIdx >= 0) {
        usedChoiceIndexes.add(imageIdx);
        matchedCount += 1;
      }
      continue;
    }

    const ranked = normalizedChoices
      .map((choice, idx) => ({
        idx,
        score: fuzzyScore(answer, choice),
        exact: choice === answer,
        includes: choice.includes(answer) || answer.includes(choice)
      }))
      .filter(candidate => !usedChoiceIndexes.has(candidate.idx))
      .sort((a, b) => (Number(b.exact) - Number(a.exact)) || (b.score - a.score));

    const best = ranked[0];
    if (!best) continue;

    if (best.exact || best.score >= MIN_TEXT_MATCH_SCORE || (best.includes && best.score >= 0.7)) {
      usedChoiceIndexes.add(best.idx);
      matchedCount += 1;
    }
  }

  if (isMultiSelect) return matchedCount === normalizedAnswers.length;
  return matchedCount >= 1;
}

function selectBestChoice(rawAnswer, choices) {
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error(`No choices to match against for answer: "${rawAnswer}"`);
  }

  // Match a literal choice before normalizing, which erases symbol-only answers
  // ("+", "≥") or symbol-bearing ones ("C++", "C#") that fold to a bare letter.
  const rawKey = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const wanted = rawKey(rawAnswer);
  if (wanted) {
    const literal = choices.find(c => rawKey(c) === wanted);
    if (literal) return literal;
  }

  const cleaned = normalizeText(rawAnswer);
  if (!cleaned) return choices[0];

  const exact = choices.find(choice => normalizeText(choice) === cleaned);
  if (exact) return exact;

  const substringMatch = choices.find(choice => {
    const normalizedChoice = normalizeText(choice);
    return normalizedChoice && (normalizedChoice.includes(cleaned) || cleaned.includes(normalizedChoice));
  });
  if (substringMatch) return substringMatch;

  const scored = choices
    .map(choice => ({ choice, score: fuzzyScore(cleaned, normalizeText(choice)) }))
    .sort((a, b) => b.score - a.score);

  // Always return the best-guess - caller can decide what to do with a low-confidence answer.
  return scored[0]?.choice ?? choices[0];
}

function parseMultiSelectResponse(raw, choices) {
  const text = String(raw || '');
  const lines = text.split('\n');

  // First preference: per-line option verdicts - tolerant of the shapes models
  // actually emit ("1:YES", "1. NO", "- 2) Yes", "**3**: correct", ...).
  const verdictNums = [];
  let sawVerdictLine = false;
  for (const line of lines) {
    const match = line.match(
      /^\s*(?:[-*•]\s*)?(?:\*{1,2})?(?:option|choice|#)?\s*(\d+)(?:\*{1,2})?\s*[:.)\-–]\s*(?:\*{1,2})?(YES|Y|TRUE|CORRECT|NO|N|FALSE|INCORRECT)\b/i
    );
    if (!match) continue;
    const number = parseInt(match[1], 10);
    if (number < 1 || number > choices.length) continue;
    sawVerdictLine = true;
    if (/^(YES|Y|TRUE|CORRECT)$/i.test(match[2])) verdictNums.push(number);
  }

  if (verdictNums.length > 0) {
    const unique = [...new Set(verdictNums)].sort((a, b) => a - b);
    return unique.map(number => choices[number - 1]);
  }
  // The model used the verdict format but marked everything NO. Rather than scrape
  // prose (which would resurrect a rejected option), signal the caller to retry.
  if (sawVerdictLine) {
    throw new Error(`Model marked all options NO for multi-select: "${raw}"`);
  }

  // Fallback: the model didn't use the verdict format. Scrape option numbers
  // from prose, but (a) ignore meta-counts like "4 options" and (b) drop numbers
  // the model explicitly rejected ("2 is wrong", "not 3", "1: NO"), so we never
  // submit an option the model ruled out.
  const prose = text.replace(/\b\d+\s+(?:options?|choices?|answers?|questions?)\b/gi, ' ');
  const scraped = [...new Set(
    [...prose.matchAll(/\b\d+\b/g)]
      .map(match => parseInt(match[0], 10))
      .filter(number => number >= 1 && number <= choices.length)
  )];

  const kept = scraped.filter(number => {
    const isWrong = new RegExp(`\\b${number}\\b\\s*(?:is|are|was|were|:|\\.|\\)|-|–|=)?\\s*(?:no|wrong|incorrect|false|not\\s+correct|not\\s+right)\\b`, 'i');
    const notN = new RegExp(`\\b(?:not|exclude|excluding|rule\\s+out|skip|omit)\\s+(?:option\\s+|choice\\s+|number\\s+)?${number}\\b`, 'i');
    return !isWrong.test(prose) && !notN.test(prose);
  });

  const finalNums = (kept.length ? kept : scraped).sort((a, b) => a - b);
  if (finalNums.length > 0) {
    return finalNums.map(number => choices[number - 1]);
  }

  throw new Error(`Could not parse multi-select answer: "${raw}"`);
}

// Vision models sometimes leave a final note after the coordinates, so scan the
// tail of the response instead of trusting the last line only.
function parsePinCoordinates(raw) {
  const lines = String(raw || '').trim().split(/\n+/).map(line => line.trim()).filter(Boolean);
  const finalLine = lines.at(-1) || '';
  let match = finalLine.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);

  if (!match) {
    const coordinateLines = lines.filter(line => /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(line.trim()));
    if (coordinateLines.length === 1) {
      match = coordinateLines[0].match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
    }
  }

  // Coordinates at the very END of the final line (after a label or reasoning),
  // allowing only trailing punctuation - never a pair buried in prose like
  // "Confidence 90, 80 percent sure".
  if (!match) {
    match = finalLine.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)[.)\]\s]*$/);
  }

  if (!match) {
    throw new Error(`Could not parse coordinates from model output: "${raw}"`);
  }

  const x = parseFloat(match[1]);
  const y = parseFloat(match[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`Could not parse coordinates from model output: "${raw}"`);
  }

  // Only reject truly garbage values (e.g. 999,-500). Near-edge overshoots get clamped.
  if (x < -50 || x > 150 || y < -50 || y > 150) {
    throw new Error(`Pin coordinates out of range: ${x},${y}`);
  }

  return {
    x: Math.max(0, Math.min(100, x)),
    y: Math.max(0, Math.min(100, y))
  };
}

function snapSliderValue(value, sliderConfig = {}) {
  const { min, max, step } = sliderConfig;
  // Reject non-numeric input outright: Number(null), Number('') and Number([])
  // all coerce to 0, which would silently submit a bogus slider answer.
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && value.trim() === '')) {
    throw new Error(`Invalid slider value: ${value}`);
  }
  let next = Number(value);
  if (!Number.isFinite(next)) throw new Error(`Invalid slider value: ${value}`);
  if (Number.isFinite(min) && Number.isFinite(step) && step > 0) {
    next = min + Math.round((next - min) / step) * step;
  }
  if (Number.isFinite(min)) next = Math.max(min, next);
  if (Number.isFinite(max)) next = Math.min(max, next);
  return Number.isInteger(next) ? next : Number(next.toFixed(6));
}

// Pull numeric values out of model text: drop thousands separators, ignore stray
// dots, keep order. Used to parse slider answers that come wrapped in reasoning.
function extractNumbers(raw) {
  const text = String(raw || '').replace(/(?<=\d),(?=\d)/g, '');
  return (text.match(/-?\d+(?:\.\d+)?/g) || []).map(Number).filter(Number.isFinite);
}

// Strict pass keeps every tile's text (even hyphen/symbol-only tiles); loose pass
// also drops punctuation and model-added separators ("A → B", "A，B"). Greedy
// first, brute force on the small leftovers.
const TILE_NORM_STRICT = s => s.toLowerCase().replace(/\s/g, '');
const TILE_NORM_LOOSE = s => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function computeTileOrder(answer, tiles) {
  return tileOrderWith(answer, tiles, TILE_NORM_STRICT) || tileOrderWith(answer, tiles, TILE_NORM_LOOSE);
}

function tileOrderWith(answer, tiles, norm) {
  const answerLower = norm(String(answer || ''));
  // Keep each real tile's original index but drop empty/blank tiles - a stray
  // blank element must never be placed into the order (it would get clicked and
  // mis-submit the jumble). A pass gives up if normalizing would erase a real tile.
  const all = (tiles || []).map((tile, idx) => ({ idx, blank: !String(tile || '').trim(), text: norm(String(tile || '')) }));
  if (all.some(entry => !entry.blank && !entry.text)) return null;
  const real = all.filter(entry => entry.text.length > 0);

  const used = new Set();
  const order = [];
  let pos = 0;

  while (pos < answerLower.length && order.length < real.length) {
    let found = false;
    const candidates = real
      .filter(entry => !used.has(entry.idx))
      .sort((a, b) => b.text.length - a.text.length);

    for (const candidate of candidates) {
      if (answerLower.startsWith(candidate.text, pos)) {
        order.push(candidate.idx);
        used.add(candidate.idx);
        pos += candidate.text.length;
        found = true;
        break;
      }
    }
    if (!found) break;
  }

  if (order.length === real.length && pos === answerLower.length) return order;
  if (real.length > 8) return null;

  const textOf = new Map(real.map(entry => [entry.idx, entry.text]));
  function permute(remaining, current) {
    if (remaining.length === 0) {
      return current.map(idx => textOf.get(idx)).join('') === answerLower ? current : null;
    }
    for (let i = 0; i < remaining.length; i += 1) {
      const next = [...current, remaining[i]];
      if (!answerLower.startsWith(next.map(idx => textOf.get(idx)).join(''))) continue;
      const result = permute([...remaining.slice(0, i), ...remaining.slice(i + 1)], next);
      if (result) return result;
    }
    return null;
  }

  return permute(real.map(entry => entry.idx), []);
}

// Parse a model reply like "2, 4, 1, 3" into a zero-based order. Returns null
// unless the numbers are exactly a permutation of 1..n.
function parseTileOrder(raw, n) {
  const nums = (String(raw || '').match(/\d+/g) || []).map(Number);
  if (nums.length !== n) return null;
  if (new Set(nums).size !== n || nums.some(x => x < 1 || x > n)) return null;
  return nums.map(x => x - 1);
}

return { validateAnswerSet, selectBestChoice, parseMultiSelectResponse, parsePinCoordinates, snapSliderValue, extractNumbers, computeTileOrder, parseTileOrder };
})();
/* module: storage (core/storage.js) */
__mods.storage = (function(){
'use strict';
// Shared storage helpers live here so popup, background, and API code stay in sync.

async function migrateApiKeyToLocal() {
  const [local, sync] = await Promise.all([
    chrome.storage.local.get(['openaiApiKey']),
    chrome.storage.sync.get(['openaiApiKey'])
  ]);

  const localKey = (local.openaiApiKey || '').trim();
  const syncKey = (sync.openaiApiKey || '').trim();

  if (localKey) {
    if (syncKey) await chrome.storage.sync.remove(['openaiApiKey']);
    return localKey;
  }

  if (syncKey) {
    await chrome.storage.local.set({ openaiApiKey: syncKey });
    await chrome.storage.sync.remove(['openaiApiKey']);
    return syncKey;
  }

  return '';
}

// Quick way to get the key without caring about the sync->local migration.
async function getApiKey() {
  const local = await chrome.storage.local.get(['openaiApiKey']);
  const key = (local.openaiApiKey || '').trim();
  if (key) {
    const sync = await chrome.storage.sync.get(['openaiApiKey']);
    if ((sync.openaiApiKey || '').trim()) {
      await chrome.storage.sync.remove(['openaiApiKey']);
    }
    return key;
  }
  return migrateApiKeyToLocal();
}

return { migrateApiKeyToLocal, getApiKey };
})();
/* module: openai (openai.js) */
__mods.openai = (function(){
'use strict';
// kAIhoot - OpenAI integration

const {applyFastMode, DEFAULT_MODEL, isReasoningModel, normalizeReasoningEffort, resolveModelSettings} = __mods.constants;
const {computeTileOrder, extractNumbers, parseMultiSelectResponse, parsePinCoordinates, parseTileOrder, selectBestChoice, snapSliderValue} = __mods.matching;
const {getApiKey} = __mods.storage;

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const API_TIMEOUT_MS = 15000;
const MAX_RETRIES = 2;

const NEED_IMAGE = 'NEED_IMAGE';
const VISION_TIMEOUT_MS = 25000;
const PIN_TIMEOUT_MS = 30000; // pin vision reasons over the whole image - allow longer than the general vision path
const REASONING_PADS = { none: 0, minimal: 200, low: 500, medium: 1200, high: 2500, xhigh: 4000, max: 6000 };

const STYLE = 'color:#6ee7b7;font-weight:bold';
const log = (...args) => console.log('%c[OpenAI]', STYLE, ...args);
const warn = (...args) => console.warn('%c[OpenAI]', STYLE, ...args);

// Recognize "model not found / no access" errors so the UI can give an
// actionable message (and skip the pointless retry) instead of a raw API error.
function classifyOpenAIError(prefix, status, errMsg, model) {
  const m = String(errMsg || '').toLowerCase();
  const modelError = status === 404 ||
    (/\bmodel\b/.test(m) && /(does not exist|not found|do not have access|is not available|unsupported|deprecated)/.test(m));
  if (modelError) {
    return new Error(`Model "${model}" is unavailable on your account - open kAIhoot settings and pick another model.`);
  }
  return new Error(`${prefix}: ${errMsg}`);
}

async function getOpenAISettings() {
  const sync = await chrome.storage.sync.get(['openaiModel', 'openaiVisionModel', 'fastMode']);
  const apiKey = await getApiKey();
  return { apiKey, ...resolveModelSettings(sync) };
}

async function isFastModeEnabled() {
  const { fastMode } = await chrome.storage.sync.get(['fastMode']);
  return !!fastMode;
}

// Single POST path for every call: applies Fast mode, times out, retries on
// 429/5xx, and transparently drops service_tier if the model rejects it.
async function postOpenAI(apiKey, body, { timeoutMs = API_TIMEOUT_MS, retries = 0, prefix = 'OpenAI', model = body?.model, fastMode } = {}) {
  const useFast = fastMode ?? await isFastModeEnabled();
  const payload = applyFastMode({ ...body }, useFast);

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) log('Retry attempt', attempt);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await gmFetch(OPENAI_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (resp.ok) return await resp.json();

      if ((resp.status === 429 || resp.status >= 500) && attempt < retries) {
        await new Promise(r => setTimeout(r, Math.min(1000 * 2 ** attempt, 4000) * (0.5 + Math.random() * 0.5)));
        continue;
      }

      let errMsg;
      try { errMsg = (await resp.json())?.error?.message || `HTTP ${resp.status}`; }
      catch { errMsg = `HTTP ${resp.status}`; }

      // Priority tier not available on this model/account - retry as a normal
      // request. Dropping the tier isn't a transient retry, so don't spend one
      // (this matters for calls made with retries: 0, like vision/pin).
      if (resp.status === 400 && payload.service_tier && /service_tier|priority/i.test(errMsg)) {
        warn(`Model "${model}" rejected service_tier - retrying without Fast mode`);
        delete payload.service_tier;
        attempt--;
        continue;
      }

      throw classifyOpenAIError(prefix, resp.status, errMsg, model);
    } catch (err) {
      clearTimeout(timeout);
      lastError = err.name === 'AbortError' ? new Error(`${prefix} request timed out (${Math.round(timeoutMs / 1000)}s)`) : err;
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, Math.min(1000 * 2 ** attempt, 4000) * (0.5 + Math.random() * 0.5)));
        continue;
      }
      throw lastError;
    }
  }
  throw lastError ?? new Error(`${prefix} call failed after all retries`);
}

// --- Single-answer questions ---

async function answerQuestion(title, choices, imageUrl) {
  const { apiKey, model, visionModel } = await getOpenAISettings();
  if (!apiKey) throw new Error('No OpenAI API key configured.');
  if (!Array.isArray(choices) || choices.length === 0) throw new Error('No answer choices provided.');

  const numbered = choices.map((c, i) => `${i + 1}) ${c}`).join('\n');
  const prompt = `Question: ${title}\n\n${numbered}\n\nThink about what the question is really asking, then reply with ONLY the number (1-${choices.length}) of the correct answer.`;

  const needImageHint = imageUrl
    ? '\nIMPORTANT: You are NOT seeing any image. If the question refers to visual content (code, diagram, graph, photo, equation, table) that you cannot see and that is essential to determine the answer, respond with ONLY: NEED_IMAGE. Do NOT guess when the answer depends on unseen visual content.'
    : '';

  const data = await callOpenAI(apiKey, model, prompt, {
    systemPrompt: 'You are a quiz-answering engine with strong general knowledge. Read the question carefully. Watch out for trick wording, negatives, and "best" qualifiers. Respond with ONLY a single number. No words, no punctuation.' + needImageHint,
    maxTokens: 16,
    stop: ['\n'],
    reasoningEffort: 'minimal'
  });

  const raw = (data?.choices?.[0]?.message?.content || '').trim();

  if (imageUrl && raw.toUpperCase().includes(NEED_IMAGE)) {
    log('Model requested image context - retrying with vision model');
    try {
      return await answerQuestionWithVision(title, choices, imageUrl, apiKey, visionModel);
    } catch (visionErr) {
      warn(`Vision fallback failed: ${visionErr.message} - guessing from text`);
      return await answerTextFallback(title, choices, apiKey, model);
    }
  }

  const match = raw.match(/\d+/);
  const idx = match ? parseInt(match[0], 10) : NaN;

  if (Number.isFinite(idx) && idx >= 1 && idx <= choices.length) {
    log(`Parsed choice #${idx} -> "${choices[idx - 1]}"`);
    return choices[idx - 1];
  }

  warn(`Number parse failed, raw: "${raw}" - text fallback`);
  return await answerTextFallback(title, choices, apiKey, model);
}

// --- Multi-select questions ---

async function answerMultiSelect(title, choices, imageUrl) {
  const { apiKey, model, visionModel } = await getOpenAISettings();
  if (!apiKey) throw new Error('No OpenAI API key configured.');
  if (!Array.isArray(choices) || choices.length === 0) throw new Error('No answer choices provided.');

  const numbered = choices.map((c, i) => `${i + 1}) ${c}`).join('\n');
  const prompt = `Question: ${title}\n\n${numbered}\n\nThis is a multi-select quiz - there are MULTIPLE correct answers.\nFor EACH option, evaluate whether it DIRECTLY and CORRECTLY answers the question.\nMark YES only if the option is a correct answer. Mark NO if it is wrong, only partly true, or not what the question asks for.\nRespond with one line per option: NUMBER:YES or NUMBER:NO`;

  const needImageHint = imageUrl
    ? '\nIMPORTANT: You are NOT seeing any image. If the question refers to visual content (code, diagram, graph, photo, equation, table) that you cannot see and that is essential to evaluate the answers, respond with ONLY: NEED_IMAGE. Do NOT guess when the answers depend on unseen visual content.'
    : '';

  const data = await callOpenAI(apiKey, model, prompt, {
    systemPrompt: 'You are a quiz-answering engine with strong general knowledge. For multi-select questions, evaluate EACH option independently and carefully. Mark YES for EVERY option that directly and correctly answers the question (typically 2 or more, occasionally 1 or all). An option that is false or irrelevant should be marked NO. Format: NUMBER:YES or NUMBER:NO, one per line, no extra text.' + needImageHint,
    maxTokens: 1000,
    reasoningEffort: 'low'
  });

  const raw = (data?.choices?.[0]?.message?.content || '').trim();
  log(`Multi-select raw: "${raw}"`);

  if (imageUrl && raw.toUpperCase().includes(NEED_IMAGE)) {
    log('Model requested image context for multi-select - retrying with vision');
    try {
      return await answerMultiSelectWithVision(title, choices, imageUrl, apiKey, visionModel);
    } catch (visionErr) {
      warn(`Vision multi-select failed: ${visionErr.message} - guessing from text`);
      const single = await answerTextFallback(title, choices, apiKey, model);
      return [single];
    }
  }

  try {
    const result = parseMultiSelectResponse(raw, choices);
    log(`Multi-select parsed -> ${JSON.stringify(result)}`);
    return result;
  } catch (parseErr) {
    warn(`Multi-select parse failed (${parseErr.message}) - retrying once`);
    try {
      const retryData = await callOpenAI(apiKey, model, prompt, {
        systemPrompt: 'Evaluate each numbered option and output ONLY lines of NUMBER:YES or NUMBER:NO.',
        maxTokens: 1000,
        reasoningEffort: 'low'
      });
      const retryResult = parseMultiSelectResponse((retryData?.choices?.[0]?.message?.content || '').trim(), choices);
      log(`Multi-select retry parsed -> ${JSON.stringify(retryResult)}`);
      return retryResult;
    } catch (retryErr) {
      warn(`Multi-select retry failed: ${retryErr.message} - single answer fallback`);
      const single = await answerTextFallback(title, choices, apiKey, model);
      return [single];
    }
  }
}

// --- Pin-it questions ---

async function answerPinQuestion(title, imageUrl) {
  const { apiKey, visionModel } = await getOpenAISettings();
  if (!apiKey) throw new Error('No OpenAI API key configured.');
  if (!imageUrl) throw new Error('No image URL for pin question.');

  const prompt = `You must place a pin on this image to answer a quiz question:
"${title}"

COORDINATE SYSTEM:
- X=0 is the LEFT edge, X=100 is the RIGHT edge
- Y=0 is the TOP edge, Y=100 is the BOTTOM edge
- The center of the image is X=50, Y=50

STEP BY STEP:
1. Describe what you see (world map? regional map? photo? diagram? chart?).
2. Figure out what the question wants you to find.
3. If it's a MAP: look at the actual coastlines, borders, and labels visible in THIS specific image. Different maps use different projections and crops, so do NOT assume fixed positions. Instead, find recognizable landmarks in the image (continent shapes, labeled countries, visible borders) and estimate your target relative to those.
4. If it's NOT a map: find the exact visible feature the question asks about. Place the pin on the object itself, not on empty space around it.
5. Pick a visible reference point near your target and estimate its coordinates.
6. Estimate your target's coordinates relative to that reference point.
7. Sanity check EACH coordinate:
   - If you said "about 1/3 from the left", X should be near 33. If you said "about 1/4", X should be near 25. Actually do the division.
   - If you said "about 2/5 from the top", Y should be near 40. NOT 58. Convert your fraction to a number.
   - Is the target left/right of center? Then X should be below/above 50.
   - Is the target above/below center? Then Y should be below/above 50.

COMMON MISTAKES TO AVOID:
- MATH ERRORS: "2/5 from the top" = Y=40, NOT Y=58. "1/4 from the left" = X=25, NOT X=35. Always convert fractions to percentages correctly.
- On maps: don't guess from memory where a country "should" be. Look at where it actually appears in THIS image.
- Don't place pins on margins, labels, captions, legends, or whitespace.
- Don't place pins in the ocean when the question asks about land.
- For "base/bottom/foot" targets, place on the visible structure, not blank space below it.

Show your reasoning, then on the FINAL line output ONLY: X,Y
Example: 65.0,40.0`;

  log(`Pin question - vision model: ${visionModel}, image: ${imageUrl?.slice(0, 80)}...`);

  const visionIsReasoning = isReasoningModel(visionModel);
  const body = {
    model: visionModel,
    messages: [
      { role: visionIsReasoning ? 'developer' : 'system', content: 'You are a spatial reasoning expert. You will be shown an image and asked to place a pin at a specific location. Look carefully at the actual image content - maps can be any projection, any crop, any style. Reason step by step from what you see, then output coordinates. Your final line must be ONLY X,Y (0-100 scale).' },
      { role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } }] }
    ]
  };
  if (visionIsReasoning) {
    const effort = normalizeReasoningEffort(visionModel, 'low');
    body.max_completion_tokens = 800 + (REASONING_PADS[effort] ?? 500);
    body.reasoning_effort = effort;
  } else {
    body.max_tokens = 800;
    body.temperature = 0.1;
  }

  const data = await postOpenAI(apiKey, body, { timeoutMs: PIN_TIMEOUT_MS, prefix: 'OpenAI Vision', model: visionModel });
  const raw = (data?.choices?.[0]?.message?.content || '').trim();
  log(`Vision response:\n${raw}`);

  return parsePinCoordinates(raw);
}

// --- Open-ended (type answer) questions ---

async function answerOpenEndedQuestion(title, imageUrl) {
  const { apiKey, model, visionModel } = await getOpenAISettings();
  if (!apiKey) throw new Error('No OpenAI API key configured.');

  const prompt = `Quiz question: "${title}"\n\nThis is a fill-in-the-blank or short answer quiz question. Give the most likely intended answer.\nIf it's a fill-in-the-blank (contains ___ or a gap), give the word or short phrase that best completes the sentence.\nThink about what a teacher or quiz creator would expect as the correct answer.\nRespond with ONLY the answer - max 20 characters, no explanation.`;

  const needImageHint = imageUrl
    ? '\nIMPORTANT: You are NOT seeing any image. If the question refers to visual content (code, diagram, graph, photo, equation, table) that you cannot see and that is essential to determine the answer, respond with ONLY: NEED_IMAGE. Do NOT guess when the answer depends on unseen visual content.'
    : '';

  const data = await callOpenAI(apiKey, model, prompt, {
    systemPrompt: 'You answer quiz questions with short, precise answers. Your answer must be 20 characters or fewer. For fill-in-the-blank questions, give the single most expected word or phrase that completes the sentence. Think like a student answering a classroom quiz. Give only the answer - no explanation.' + needImageHint,
    maxTokens: 64, // 20 CJK characters can cost well over 24 tokens
    reasoningEffort: 'medium'
  });

  let answer = (data?.choices?.[0]?.message?.content || '').trim();

  if (imageUrl && answer.toUpperCase().includes(NEED_IMAGE)) {
    log('Model requested image context for open-ended - retrying with vision');
    return await answerOpenEndedWithVision(title, imageUrl, apiKey, visionModel);
  }

  // Strip quotes, markdown bold/italic/code, trailing punctuation, common prefixes
  answer = answer.replace(/^["'`*_]+|["'`*_]+$/g, '');
  answer = answer.replace(/^(?:the answer is|answer:|it'?s)\s*/i, '');
  answer = answer.replace(/[.!。！]$/, '');
  answer = answer.trim();
  if (answer.length > 20) answer = answer.substring(0, 20);
  if (!answer) throw new Error('Empty answer from AI');
  log(`Open-ended answer: "${answer}" (${answer.length} chars)`);
  return answer;
}

// --- Slider questions ---

async function answerSliderQuestion(title, sliderConfig, imageUrl) {
  const { apiKey, model, visionModel } = await getOpenAISettings();
  if (!apiKey) throw new Error('No OpenAI API key configured.');

  const { min, max, step, unit } = sliderConfig;
  const hasRange = min != null && max != null;

  let rangeInfo = '';
  let snapHint = '';
  if (hasRange) {
    rangeInfo = `\nRange: ${min} to ${max} (step: ${step || 'unknown'})${unit ? ` (unit: ${unit})` : ''}`;
    if (step) {
      const numSteps = Math.round((max - min) / step);
      if (numSteps <= 30) {
        const points = [];
        for (let i = 0; i <= numSteps; i++) points.push(min + i * step);
        snapHint = `\nValid values: ${points.join(', ')}`;
      } else {
        snapHint = `\nThe answer MUST be exactly: ${min} + (N x ${step}) for some integer N.`;
      }
    }
  } else {
    if (unit) rangeInfo = `\nUnit: ${unit}`;
    if (step) rangeInfo += `${rangeInfo ? ', ' : '\n'}Step size: ${step}`;
  }

  const prompt = `Question: ${title}\n\nThis is a slider question on a quiz. You need to pick the correct numeric value.${rangeInfo}${snapHint}\n\nIMPORTANT: Think carefully about the factual answer to this question first. This is a knowledge/trivia question - use your real-world knowledge to determine the correct answer${hasRange ? ', then pick the closest valid value in the range' : ''}.\n\nReply with ONLY a single number. No words, no units, no punctuation - just the number.`;

  const needImageHint = imageUrl
    ? '\nIMPORTANT: You are NOT seeing any image. If the question refers to visual content (code, diagram, graph, photo, equation, table) that you cannot see and that is essential to determine the answer, respond with ONLY: NEED_IMAGE.'
    : '';

  const data = await callOpenAI(apiKey, model, prompt, {
    systemPrompt: 'You are a quiz-answering engine with strong general knowledge. For slider questions, think about the real-world factual answer first, then pick the closest valid value on the slider. Respond with ONLY a single number. No explanation, no units - just the number.' + needImageHint,
    maxTokens: 32,
    reasoningEffort: 'low'
  });

  const raw = (data?.choices?.[0]?.message?.content || '').trim();

  if (imageUrl && raw.toUpperCase().includes(NEED_IMAGE)) {
    log('Model requested image context for slider - retrying with vision');
    return await answerSliderWithVision(title, sliderConfig, imageUrl, apiKey, visionModel);
  }

  const cleaned = raw.replace(/[\s,]/g, '');
  const numMatch = cleaned.match(/-?[\d.]+/);
  if (!numMatch) throw new Error(`Could not parse slider answer: "${raw}"`);

  const value = parseFloat(numMatch[0]);
  if (isNaN(value)) throw new Error(`Could not parse slider answer: "${raw}"`);
  const snapped = snapSliderValue(value, sliderConfig);
  log(`Slider answer: ${value} -> snapped ${snapped} (raw: "${raw}")`);
  return snapped;
}

// --- Jumble ---

async function answerJumbleQuestion(title, tiles) {
  const { apiKey, model } = await getOpenAISettings();
  if (!apiKey) throw new Error('No OpenAI API key configured.');
  if (!tiles || tiles.length === 0) throw new Error('No jumble tiles provided.');

  // Ask for the tile ORDER (numbers), not free text: a free-text phrase picks up
  // separators or paraphrase the tiles don't contain and can't be mapped back.
  const numbered = tiles.map((t, i) => `${i + 1}) ${t}`).join('\n');
  const prompt = `Question: ${title}\n\nArrange ALL of these tiles (each exactly once) into the correct order:\n${numbered}\n\nReply with ONLY the tile numbers in the correct order, comma-separated (e.g. 2,4,1,3). Nothing else.`;
  const useModel = model.includes('nano') ? DEFAULT_MODEL : model;

  const data = await callOpenAI(apiKey, useModel, prompt, {
    systemPrompt: 'You are a quiz expert. Given numbered shuffled tiles, output the correct order as tile numbers. Reply with ONLY comma-separated numbers. No explanation.',
    maxTokens: 16 + tiles.length * 4,
    reasoningEffort: 'low'
  });

  const raw = (data?.choices?.[0]?.message?.content || '').trim();
  const order = parseTileOrder(raw, tiles.length) || computeTileOrder(raw, tiles);
  if (!order) throw new Error(`Could not parse jumble order: "${raw.slice(0, 80)}"`);
  const answer = order.map(i => tiles[i]).join(' ');
  log(`Jumble order: ${order.map(i => i + 1).join(',')} -> "${answer}"`);
  return answer;
}

// --- Text fallback ---

async function answerTextFallback(title, choices, apiKey, model) {
  const numbered = choices.map((c, i) => `${i + 1}) ${c}`).join('\n');
  const prompt = `Question: ${title}\n\n${numbered}\n\nReply with the EXACT text of the correct option. Nothing else.`;

  const data = await callOpenAI(apiKey, model, prompt, {
    systemPrompt: 'You solve multiple-choice questions. Reply with ONLY the exact text of the correct option. No explanation, no numbering.',
    maxTokens: 80
  });

  const raw = (data?.choices?.[0]?.message?.content || '').trim();
  return selectBestChoice(raw, choices);
}

// --- Raw API call with timeout + retry ---

async function callOpenAI(apiKey, model, userPrompt, opts = {}) {
  const {
    systemPrompt = 'You answer multiple-choice questions.',
    maxTokens = 40,
    stop = undefined,
    reasoningEffort = 'minimal'
  } = opts;
  const reasoning = isReasoningModel(model);

  const body = {
    model,
    messages: [
      { role: reasoning ? 'developer' : 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };

  if (reasoning) {
    const effort = normalizeReasoningEffort(model, reasoningEffort);
    body.max_completion_tokens = maxTokens + (REASONING_PADS[effort] ?? 500);
    body.reasoning_effort = effort;
  } else {
    body.max_tokens = maxTokens;
    body.temperature = 0;
    if (stop) body.stop = stop;
  }

  const data = await postOpenAI(apiKey, body, { retries: MAX_RETRIES });
  log(`Response: "${(data?.choices?.[0]?.message?.content || '').trim()}"`);
  return data;
}

// --- Vision helpers (NEED_IMAGE fallback) ---

async function callVision(apiKey, visionModel, systemPrompt, textPrompt, imageUrl, opts = {}) {
  const { maxTokens = 500, timeoutMs = VISION_TIMEOUT_MS } = opts;
  const visionIsReasoning = isReasoningModel(visionModel);

  const body = {
    model: visionModel,
    messages: [
      { role: visionIsReasoning ? 'developer' : 'system', content: systemPrompt },
      { role: 'user', content: [
        { type: 'text', text: textPrompt },
        { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } }
      ]}
    ]
  };
  if (visionIsReasoning) {
    // Reasoning models spend tokens thinking; pad the budget (like callOpenAI) or
    // they can use it all up reasoning and return empty content.
    const effort = normalizeReasoningEffort(visionModel, opts.reasoningEffort || 'low');
    body.max_completion_tokens = maxTokens + (REASONING_PADS[effort] ?? 500);
    body.reasoning_effort = effort;
  } else {
    body.max_tokens = maxTokens;
    body.temperature = 0.1;
  }

  const data = await postOpenAI(apiKey, body, { timeoutMs, prefix: 'OpenAI Vision', model: visionModel });
  return (data?.choices?.[0]?.message?.content || '').trim();
}

async function answerQuestionWithVision(title, choices, imageUrl, apiKey, visionModel) {
  const numbered = choices.map((c, i) => `${i + 1}) ${c}`).join('\n');
  const prompt = `Question: ${title}\n\n${numbered}\n\nThe image contains information needed to answer this question. Look at it carefully.\nReply with ONLY the number (1-${choices.length}) of the correct answer.`;

  const raw = await callVision(apiKey, visionModel,
    'You are a quiz-answering engine with vision. The image contains critical information (code, diagram, equation, table, etc). Analyze the image carefully, then respond with ONLY a single number for the correct answer.',
    prompt, imageUrl);

  log(`Vision MCQ raw: "${raw}"`);

  // Vision models may reason before answering - extract the last valid choice number
  const numbers = [...raw.matchAll(/\b(\d+)\b/g)]
    .map(m => parseInt(m[1], 10))
    .filter(n => n >= 1 && n <= choices.length);

  if (numbers.length > 0) {
    const idx = numbers[numbers.length - 1];
    log(`Vision choice #${idx} -> "${choices[idx - 1]}"`);
    return choices[idx - 1];
  }

  warn('Vision number parse failed, trying text match');
  return selectBestChoice(raw, choices);
}

async function answerMultiSelectWithVision(title, choices, imageUrl, apiKey, visionModel) {
  const numbered = choices.map((c, i) => `${i + 1}) ${c}`).join('\n');
  const prompt = `Question: ${title}\n\n${numbered}\n\nThe image contains information needed to answer this question. Look at it carefully.\nThis is a multi-select quiz - there are MULTIPLE correct answers.\nFor EACH option, evaluate whether it is correct based on the question AND the image.\nRespond with one line per option: NUMBER:YES or NUMBER:NO`;

  const raw = await callVision(apiKey, visionModel,
    'You are a quiz-answering engine with vision. The image contains critical information. For multi-select questions, evaluate EACH option against the image content. Format: NUMBER:YES or NUMBER:NO, one per line.',
    prompt, imageUrl);

  log(`Vision multi-select raw: "${raw}"`);

  try {
    const result = parseMultiSelectResponse(raw, choices);
    log(`Vision multi-select -> ${JSON.stringify(result)}`);
    return result;
  } catch (parseErr) {
    // Extract any mentioned choice numbers as fallback
    const numbers = [...new Set(
      [...raw.matchAll(/\b(\d+)\b/g)]
        .map(m => parseInt(m[1], 10))
        .filter(n => n >= 1 && n <= choices.length)
    )];
    if (numbers.length > 0) {
      const answers = numbers.map(n => choices[n - 1]);
      log(`Vision multi-select number fallback -> ${JSON.stringify(answers)}`);
      return answers;
    }
    warn(`Vision multi-select parse failed: ${parseErr.message}`);
    return [selectBestChoice(raw, choices)];
  }
}

async function answerOpenEndedWithVision(title, imageUrl, apiKey, visionModel) {
  const prompt = `Quiz question: "${title}"\n\nThe image contains information needed to answer this question. Look at it carefully.\nThis is a short-answer quiz question. Give the most likely intended answer.\nRespond with ONLY the answer - max 20 characters, no explanation.`;

  const raw = await callVision(apiKey, visionModel,
    'You answer quiz questions with short, precise answers based on image content. Your answer must be 20 characters or fewer. Give only the answer - no explanation.',
    prompt, imageUrl, { maxTokens: 300 });

  log(`Vision open-ended raw: "${raw}"`);
  let answer = raw.replace(/^["'`*_]+|["'`*_]+$/g, '');
  answer = answer.replace(/^(?:the answer is|answer:|it'?s)\s*/i, '');
  answer = answer.replace(/[.!]$/, '');
  answer = answer.trim();
  // Vision model may include reasoning - grab the last short line
  if (answer.length > 20) {
    const lines = answer.split('\n').map(l => l.trim()).filter(Boolean);
    const lastShort = lines.reverse().find(l => l.length <= 20);
    if (lastShort) answer = lastShort;
    else answer = answer.substring(0, 20);
  }
  if (!answer) throw new Error('Empty answer from vision AI');
  log(`Vision open-ended answer: "${answer}" (${answer.length} chars)`);
  return answer;
}

async function answerSliderWithVision(title, sliderConfig, imageUrl, apiKey, visionModel) {
  const { min, max, step, unit } = sliderConfig;
  const hasRange = min != null && max != null;
  let rangeInfo = '';
  if (hasRange) {
    rangeInfo = `\nRange: ${min} to ${max}${step ? ` (step: ${step})` : ''}${unit ? ` (unit: ${unit})` : ''}`;
  }

  const prompt = `Question: ${title}\n\nThe image contains information needed to answer this question. Look at it carefully.\nThis is a slider question - pick the correct numeric value.${rangeInfo}\nReply with ONLY a single number.`;

  const raw = await callVision(apiKey, visionModel,
    'You are a quiz-answering engine with vision. Analyze the image to determine the correct numeric answer. Respond with ONLY a single number.',
    prompt, imageUrl, { maxTokens: 300 });

  log(`Vision slider raw: "${raw}"`);
  // Vision models may reason before answering - take the last clean number.
  const nums = extractNumbers(raw);
  if (nums.length === 0) throw new Error(`Could not parse vision slider answer: "${raw}"`);
  const value = nums[nums.length - 1];
  const snapped = snapSliderValue(value, sliderConfig);
  log(`Vision slider: ${value} -> snapped ${snapped}`);
  return snapped;
}

return { answerQuestion, answerMultiSelect, answerPinQuestion, answerOpenEndedQuestion, answerSliderQuestion, answerJumbleQuestion };
})();
/* router: autoresponder.js */
(function(){
'use strict';
// kAIhoot service worker. Receives questions from content.js, calls OpenAI,
// and sends the answer back.

const {DEFAULT_MODEL, DEFAULT_VISION_MODEL, upgradeModelId} = __mods.constants;
const {shortText} = __mods.text;
const {getApiKey} = __mods.storage;
const {answerJumbleQuestion, answerMultiSelect, answerOpenEndedQuestion, answerPinQuestion, answerQuestion, answerSliderQuestion} = __mods.openai;

const TAG = '[kAIhoot]';
const STYLE = 'color:#10b981;font-weight:bold';
const log = (...args) => console.log(`%c${TAG}`, STYLE, ...args);
const err = (...args) => console.error(`%c${TAG}`, STYLE, ...args);

// Clean up old model names once at startup so the popup and the worker agree.
(async () => {
  try {
    const { openaiModel, openaiVisionModel } = await chrome.storage.sync.get(['openaiModel', 'openaiVisionModel']);
    const upgradedModel = upgradeModelId(openaiModel, DEFAULT_MODEL);
    const upgradedVision = upgradeModelId(openaiVisionModel, DEFAULT_VISION_MODEL);
    const next = {};
    if (upgradedModel !== (openaiModel || '').trim().toLowerCase()) next.openaiModel = upgradedModel;
    if (upgradedVision !== (openaiVisionModel || '').trim().toLowerCase()) next.openaiVisionModel = upgradedVision;
    if (Object.keys(next).length) {
      await chrome.storage.sync.set(next);
      log(`Migrated model settings`, next);
    }
  } catch (error) {
    err('Model migration failed:', error);
  }
})();

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'manual-answer') return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]?.id) chrome.tabs.sendMessage(tabs[0].id, { action: 'manualAnswer' }).catch(() => {});
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'processQuestion') {
    handleQuestion(msg.question, sender.tab?.id, sender.frameId)
      .then(() => sendResponse({ ok: true }))
      .catch(error => sendResponse({ error: error.message }));
    return true;
  }
});

// Resolve the question's image URL from WebSocket data or DOM fallback.
async function getQuestionImage(question, tabId, frameId) {
  if (question.imageUrl) return question.imageUrl;
  const response = await sendToTabAsync(tabId, frameId, 'getQuestionImageUrl');
  return response?.imageUrl || null;
}

// Route each question type to the right OpenAI call and send the result back.
async function handleQuestion(question, tabId, frameId) {
  if (!question?.title || !tabId) return;
  const t0 = performance.now();
  const ms = () => `${Math.round(performance.now() - t0)}ms`;
  // Echo the question id so the tab can drop an answer that lands after its question is over.
  const reply = (action, data = {}) => sendToTab(tabId, frameId, action, { ...data, qid: question.qid });

  log(`Question: "${shortText(question.title, 120)}" | Type: ${question.type} | Choices: [${(question.choices || []).join(', ')}]`);

  try {
    const openaiApiKey = await getApiKey();
    if (!openaiApiKey) {
      reply('showError', { message: 'No API key set. Click the kAIhoot icon to configure.' });
      return;
    }

    const settings = await chrome.storage.sync.get([
      'highlightOption',
      'autoClickOption',
      'pinHighlightOption',
      'pinAutoClickOption',
      'answerDelay',
      'silentMode'
    ]);

    const opts = {
      highlight: settings.highlightOption !== false,
      autoClick: settings.autoClickOption !== false,
      answerDelay: settings.answerDelay ?? 0,
      silentMode: !!settings.silentMode
    };

    if (question.type === 'pin_it') {
      opts.highlight = settings.pinHighlightOption !== false;
      opts.autoClick = !!settings.pinAutoClickOption;
    }

    switch (question.type) {
      case 'pin_it': {
        let imageUrl = question.imageUrl;
        let imageSource = imageUrl ? 'websocket' : null;
        if (!imageUrl) {
          const response = await sendToTabAsync(tabId, frameId, 'getPinImageUrl');
          imageUrl = response?.imageUrl;
          imageSource = imageUrl ? 'dom' : null;
        }
        if (!imageUrl) throw new Error('No image found for pin question');
        log(`Pin image (${imageSource}): ${imageUrl.slice(0, 100)}${imageUrl.length > 100 ? '...' : ''}`);
        const coords = await answerPinQuestion(question.title, imageUrl);
        log(`Pin: ${coords.x.toFixed(1)}%, ${coords.y.toFixed(1)}% (${ms()})`);
        reply('placePin', { coords, options: opts, elapsed: ms() });
        break;
      }

      case 'jumble': {
        const answerWord = await answerJumbleQuestion(question.title, question.choices);
        log(`Jumble: "${answerWord}" (${ms()})`);
        reply('reorderJumble', { answerWord, options: opts, elapsed: ms() });
        break;
      }

      case 'slider': {
        const imageUrl = await getQuestionImage(question, tabId, frameId);
        const value = await answerSliderQuestion(question.title, question.sliderConfig || {}, imageUrl);
        log(`Slider: ${value} (${ms()})`);
        reply('setSlider', { value, options: opts, elapsed: ms() });
        break;
      }

      case 'open_ended': {
        const imageUrl = await getQuestionImage(question, tabId, frameId);
        const answer = await answerOpenEndedQuestion(question.title, imageUrl);
        log(`Open-ended: "${answer}" (${ms()})`);
        reply('typeOpenEnded', { answer, options: opts, elapsed: ms() });
        break;
      }

      default: {
        const imageUrl = await getQuestionImage(question, tabId, frameId);
        const isMultiSelect = question.type === 'multiple_select_quiz';
        let answers;
        if (isMultiSelect) {
          answers = await answerMultiSelect(question.title, question.choices, imageUrl);
        } else {
          const answer = await answerQuestion(question.title, question.choices, imageUrl);
          answers = [answer];
        }
        log(`Answer: [${answers.join(', ')}] (${ms()})`);
        reply('highlightAnswer', { answers, isMultiSelect, options: opts, elapsed: ms() });
      }
    }
  } catch (error) {
    err(`Failed (${ms()}):`, error);
    reply('showError', { message: error.message || 'Unknown error' });
  }
}

function sendToTab(tabId, frameId, action, data = {}) {
  const options = Number.isInteger(frameId) && frameId >= 0 ? { frameId } : undefined;
  chrome.tabs.sendMessage(tabId, { action, ...data }, options).catch(() => {});
}

function sendToTabAsync(tabId, frameId, action, data = {}) {
  const options = Number.isInteger(frameId) && frameId >= 0 ? { frameId } : undefined;
  return new Promise(resolve => {
    chrome.tabs.sendMessage(tabId, { action, ...data }, options, response => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(response);
    });
  });
}

})();
})();


/* ===== matching helpers (content-matching.js) ===== */
// IIFE copy of the matching logic from core/matching.js + core/text.js.
// Content scripts can't use ES modules, so we expose everything on globalThis.
(function initMatchingScope(global) {
  // Latin letters with no canonical NFKD decomposition (keep in sync with core/text.js).
  const LATIN_FOLD = {
    'ł': 'l', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'ß': 'ss', 'ı': 'i',
    'æ': 'ae', 'œ': 'oe', 'þ': 'th', 'ħ': 'h', 'ŋ': 'n', 'ŧ': 't', 'ĸ': 'k'
  };

  function normalizeText(value) {
    let text = String(value || '')
      .normalize('NFKD')
      .toLowerCase()
      .replace(/\p{M}+/gu, '')
      .replace(/[\u0142\u00f8\u0111\u00f0\u00df\u0131\u00e6\u0153\u00fe\u0127\u014b\u0167\u0138]/g, ch => LATIN_FOLD[ch] || ch)
      .replace(/["\u201c\u201d'`]/g, '')
      .replace(/&/g, ' and ')
      .trim();

    text = text.replace(/^[-*•]+\s+/, '');
    text = text.replace(/^(?:\(?[\p{L}]\)|\d{1,2}\))\s+/iu, '');

    return text
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Word-boundary phrase containment (keep in sync with core/text.js): "world
  // war" is found in "second world war", but "age" is NOT found in "center stage".
  function containsWordRun(haystack, needle) {
    if (needle.length === 0 || needle.length > haystack.length) return false;
    for (let i = 0; i + needle.length <= haystack.length; i += 1) {
      let hit = true;
      for (let j = 0; j < needle.length; j += 1) {
        if (haystack[i + j] !== needle[j]) { hit = false; break; }
      }
      if (hit) return true;
    }
    return false;
  }

  function fuzzyScore(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const wordsA = a.split(/\s+/).filter(Boolean);
    const wordsB = b.split(/\s+/).filter(Boolean);
    if (wordsA.length === 0 || wordsB.length === 0) return 0;
    const overlap = wordsA.filter(word => wordsB.includes(word)).length;
    const wordScore = overlap / Math.max(wordsA.length, wordsB.length);
    if (wordsA.length === 1 && wordsB.length === 1) {
      // CJK/compact substring (e.g. "作業系統排程" contains "作業系統") still counts.
      if (Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a))) return Math.max(wordScore, 0.88);
      return wordScore;
    }
    const phraseContained = wordsA.length >= wordsB.length
      ? containsWordRun(wordsA, wordsB)
      : containsWordRun(wordsB, wordsA);
    if (phraseContained) return Math.max(wordScore, 0.88);
    return wordScore;
  }

  function isImagePlaceholder(value) {
    return /^image\s*\d+$/i.test(normalizeText(value));
  }

  function validateAnswerSet(currentChoices, answers, isMultiSelect) {
    if (!Array.isArray(currentChoices) || currentChoices.length === 0) return true;
    if (!Array.isArray(answers) || answers.length === 0) return false;

    // A literal choice match is never stale - check before normalizing, which
    // erases symbol-only choices like "+" or "≥".
    const rawKey = value => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const rawChoices = currentChoices.map(rawKey);
    if (answers.every(answer => rawKey(answer) && rawChoices.includes(rawKey(answer)))) return true;

    const normalizedChoices = currentChoices.map(normalizeText).filter(Boolean);
    const normalizedAnswers = answers.map(normalizeText).filter(Boolean);
    if (normalizedAnswers.length === 0) return false;

    const usedChoiceIndexes = new Set();
    let matchedCount = 0;

    for (const answer of normalizedAnswers) {
      if (isImagePlaceholder(answer)) {
        const imageIdx = normalizedChoices.findIndex(
          (choice, idx) => !usedChoiceIndexes.has(idx) && /^image\s*\d+$/i.test(choice)
        );
        if (imageIdx >= 0) {
          usedChoiceIndexes.add(imageIdx);
          matchedCount += 1;
        }
        continue;
      }

      const ranked = normalizedChoices
        .map((choice, idx) => ({
          idx,
          score: fuzzyScore(answer, choice),
          exact: choice === answer,
          includes: choice.includes(answer) || answer.includes(choice)
        }))
        .filter(candidate => !usedChoiceIndexes.has(candidate.idx))
        .sort((a, b) => (Number(b.exact) - Number(a.exact)) || (b.score - a.score));

      const best = ranked[0];
      if (!best) continue;

      if (best.exact || best.score >= 0.85 || (best.includes && best.score >= 0.7)) {
        usedChoiceIndexes.add(best.idx);
        matchedCount += 1;
      }
    }

    if (isMultiSelect) return matchedCount === normalizedAnswers.length;
    return matchedCount >= 1;
  }

  function matchScore(buttonText, answer) {
    const a = normalizeText(buttonText);
    const b = normalizeText(answer);
    if (!a || !b) return 0;
    if (a === b) return 100;
    return Math.round(fuzzyScore(a, b) * 100);
  }

  // Strict pass keeps every tile's text (even hyphen/symbol-only); loose pass also
  // drops punctuation and model separators ("A → B", "A，B"). Keep in sync with core/matching.js.
  const TILE_NORM_STRICT = s => s.toLowerCase().replace(/\s/g, '');
  const TILE_NORM_LOOSE = s => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

  function computeTileOrder(answer, tiles) {
    return tileOrderWith(answer, tiles, TILE_NORM_STRICT) || tileOrderWith(answer, tiles, TILE_NORM_LOOSE);
  }

  function tileOrderWith(answer, tiles, norm) {
    const answerLower = norm(String(answer || ''));
    // Drop blank tiles but give up if normalizing would erase a real one.
    const all = (tiles || []).map((tile, idx) => ({ idx, blank: !String(tile || '').trim(), text: norm(String(tile || '')) }));
    if (all.some(entry => !entry.blank && !entry.text)) return null;
    const real = all.filter(entry => entry.text.length > 0);

    const used = new Set();
    const order = [];
    let pos = 0;

    while (pos < answerLower.length && order.length < real.length) {
      let found = false;
      const candidates = real.filter(entry => !used.has(entry.idx)).sort((a, b) => b.text.length - a.text.length);

      for (const candidate of candidates) {
        if (answerLower.startsWith(candidate.text, pos)) {
          order.push(candidate.idx);
          used.add(candidate.idx);
          pos += candidate.text.length;
          found = true;
          break;
        }
      }
      if (!found) break;
    }

    if (order.length === real.length && pos === answerLower.length) return order;
    if (real.length > 8) return null;

    const textOf = new Map(real.map(entry => [entry.idx, entry.text]));
    function permute(remaining, current) {
      if (remaining.length === 0) return current.map(idx => textOf.get(idx)).join('') === answerLower ? current : null;
      for (let i = 0; i < remaining.length; i += 1) {
        const next = [...current, remaining[i]];
        if (!answerLower.startsWith(next.map(idx => textOf.get(idx)).join(''))) continue;
        const result = permute([...remaining.slice(0, i), ...remaining.slice(i + 1)], next);
        if (result) return result;
      }
      return null;
    }

    return permute(real.map(entry => entry.idx), []);
  }

  global.kAIhootMatching = {
    validateAnswerSet,
    matchScore,
    computeTileOrder
  };
})(globalThis);


/* ===== DOM adapter (content-dom-adapter.js) ===== */
// DOM helpers for finding answer buttons and submit buttons.
// IIFE because content scripts run as classic scripts.
(function initDomAdapter(global) {
  const ANSWER_SELECTORS = [
    'button[data-functional-selector^="answer-"]',
    '[data-functional-selector^="answer-" i]',
    '[data-functional-selector*="question-choice" i]',
    '[data-functional-selector*="answer-card" i]',
    '[data-functional-selector="answer-option"]',
    '[data-functional-selector="answer"]',
    '[data-functional-selector="answer-button"]',
    'button[data-functional-selector*="answer"]',
    'button[class*="answer"]',
    'button[class*="choice__Choice"]',
  ];

  const SUBMIT_SELECTORS = [
    'button[data-functional-selector="submit-button"]',
    'button[data-functional-selector="multi-select-submit-button"]',
    'button[data-functional-selector="multi-select-submit"]',
    'button[data-functional-selector="pin-answer-submit"]',
    'button[data-functional-selector="jumble-submit-button"]',
    'button[data-functional-selector="slider-submit"]',
    'button[data-functional-selector="text-answer-submit"]',
    'button[data-functional-selector*="submit"]',
    'button[data-functional-selector="confirm"]',
    'button[type="submit"]',
  ];

  function findFirstVisible(selectors, root = document) {
    for (const selector of selectors) {
      const element = root.querySelector(selector);
      if (element && !element.disabled && element.offsetParent !== null) {
        return { element, selector };
      }
    }
    return { element: null, selector: null };
  }

  function findAnswerElements(root = document) {
    for (const selector of ANSWER_SELECTORS) {
      const elements = root.querySelectorAll(selector);
      if (elements.length > 0) return Array.from(elements);
    }
    return [];
  }

  function findSubmitButton(root = document) {
    return findFirstVisible(SUBMIT_SELECTORS, root);
  }

  function cleanButtonText(element) {
    if (!element) return '';

    const image = element.querySelector('img[aria-label]');
    if (image) {
      const label = image.getAttribute('aria-label')?.trim();
      if (label) return label.toLowerCase();
    }

    const clone = element.cloneNode(true);
    // Drop our own checkmark and Kahoot's icon-font nodes so their text doesn't
    // leak into the label. (A blanket /icon/gi strip used to corrupt real
    // answers like "Silicon" -> "sil".)
    clone.querySelectorAll('.kaihoot-checkmark, [data-functional-selector="icon"], svg').forEach(node => node.remove());
    let text = clone.textContent.toLowerCase().trim().replace(/\s+/g, ' ').trim();

    // Kahoot sometimes renders the SAME label in 2-3 sibling nodes, so textContent
    // comes out doubled/tripled. Collapse that ONLY when the repeated unit really
    // appears as repeated DOM nodes - never a single word that is genuinely a
    // reduplication (couscous, bonbon, tutu, 2525...).
    for (const divisor of [3, 2]) {
      if (text.length < divisor * 2) continue;
      const chunk = text.length / divisor;
      if (!Number.isInteger(chunk)) continue;
      const part = text.substring(0, chunk);
      if (part.repeat(divisor) !== text) continue;
      const repeatedNodes = [...clone.querySelectorAll('*')]
        .filter(node => node.textContent.toLowerCase().replace(/\s+/g, ' ').trim() === part).length;
      if (repeatedNodes >= divisor) { text = part; break; }
    }

    return text;
  }

  global.kAIhootDomAdapter = {
    findAnswerElements,
    findSubmitButton,
    cleanButtonText
  };
})(globalThis);


/* ===== page WebSocket hook (injected.js), injected into the page world ===== */
const INJECTED_SRC = "// This file runs in the page context so it can talk to Kahoot's real\r\n// WebSocket and React tree.\r\n\r\n(function () {\r\n  'use strict';\r\n\r\n  // Styled logs so kAIhoot stands out in DevTools among Kahoot's own noise.\r\n  const TAG = '[kAIhoot]';\r\n  const STYLE = 'color:#10b981;font-weight:bold';\r\n  const log = (...args) => console.log(`%c${TAG}`, STYLE, ...args);\r\n  const warn = (...args) => console.warn(`%c${TAG}`, STYLE, ...args);\r\n  // CustomEvent detail must cross the page<->content world boundary; Firefox hides\r\n  // each side's objects from the other's script, so pass plain JSON strings.\r\n  const kaiSend = (name, data) => window.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(data) }));\r\n  const kaiDetail = (event) => { try { return JSON.parse(event.detail); } catch (e) { return null; } };\r\n  const OldWebSocket = window.WebSocket;\r\n\r\n  window.__kahootWS = null;\r\n  window.kahootClientId = null;\r\n  window.kahootGameId = null;\r\n  window.kahootQuestionIndex = 0;\r\n  window.kahootMessageId = 0;\r\n  window.kahootDataId = 45;\r\n  window.kahootWSTiles = [];\r\n\r\n  const ANSWERABLE_TYPES = new Set(['quiz', 'true_false', 'multiple_select_quiz', 'pin_it', 'jumble', 'slider', 'open_ended']);\r\n  const PIN_TYPES = new Set(['pin_it']);\r\n  const JUMBLE_TYPES = new Set(['jumble']);\r\n  const SLIDER_TYPES = new Set(['slider']);\r\n  const OPEN_ENDED_TYPES = new Set(['open_ended']);\r\n\r\n  // Wrap the native WebSocket so we can watch incoming questions and send answers back through the same channel.\r\n  window.WebSocket = function (url, protocols) {\r\n    const ws = protocols ? new OldWebSocket(url, protocols) : new OldWebSocket(url);\r\n    window.__kahootWS = ws;\r\n\r\n    ws.addEventListener('message', function (event) {\r\n      try {\r\n        if (typeof event.data !== 'string') return;\r\n        const data = JSON.parse(event.data);\r\n        const items = Array.isArray(data) ? data : [data];\r\n        for (const item of items) {\r\n          // Always take the clientId from the CometD handshake reply; a reconnect\r\n          // issues a fresh handshake and the old id is dead (answers get rejected).\r\n          if (item.channel === '/meta/handshake' && item.clientId) window.kahootClientId = item.clientId;\r\n          else if (item.clientId && !window.kahootClientId) window.kahootClientId = item.clientId;\r\n          if (item.data?.gameid && window.kahootGameId !== item.data.gameid) {\r\n            window.kahootGameId = item.data.gameid;\r\n            window.kahootQuestionIndex = 0;\r\n            log('Game joined:', window.kahootGameId);\r\n          }\r\n          if (item.id) {\r\n            const msgId = parseInt(item.id, 10);\r\n            if (!isNaN(msgId) && msgId > window.kahootMessageId) window.kahootMessageId = msgId;\r\n          }\r\n          // The server's reply to one of OUR answer packets: same id on the publish channel.\r\n          if (item.channel === '/service/controller' && item.successful !== undefined && pendingAcks.delete(String(item.id))) {\r\n            reportPacket({ acked: item.successful === true, rejected: item.successful !== true });\r\n          }\r\n          if (item.data?.content) parseQuestionContent(item.data.content);\r\n        }\r\n      } catch (e) { console.debug(TAG, 'WS parse error:', e.message); }\r\n    });\r\n\r\n    ws.addEventListener('open', () => log('WS connected'));\r\n\r\n    const origSend = ws.send.bind(ws);\r\n    ws.send = function (data) {\r\n      try {\r\n        const parsed = JSON.parse(data);\r\n        const items = Array.isArray(parsed) ? parsed : [parsed];\r\n        for (const item of items) {\r\n          if (item.data?.content) {\r\n            const content = typeof item.data.content === 'string' ? JSON.parse(item.data.content) : item.data.content;\r\n            if (content.type) log('WS OUT:', content.type, JSON.stringify(content).slice(0, 200));\r\n          }\r\n        }\r\n      } catch (e) { console.debug(TAG, 'WS send parse error:', e.message); }\r\n      return origSend(data);\r\n    };\r\n\r\n    ws.addEventListener('close', () => {\r\n      // A stale/overlapping socket closing must not disturb the current one\r\n      // (a reconnect may have already installed a newer socket).\r\n      if (window.__kahootWS !== ws) return;\r\n      log('WS closed');\r\n      window.__kahootWS = null;\r\n      window.kahootClientId = null;\r\n      window.kahootGameId = null;\r\n      window.kahootQuestionIndex = 0;\r\n      window.kahootMessageId = 0;\r\n      window.dispatchEvent(new CustomEvent('kahootGameReset'));\r\n    });\r\n\r\n    return ws;\r\n  };\r\n\r\n  window.WebSocket.prototype = OldWebSocket.prototype;\r\n  Object.defineProperties(window.WebSocket, {\r\n    CONNECTING: { value: 0 }, OPEN: { value: 1 }, CLOSING: { value: 2 }, CLOSED: { value: 3 }\r\n  });\r\n\r\n  const _decodeEl = document.createElement('textarea');\r\n\r\n  // Kahoot mixes plain text with HTML-encoded strings. Normalize them once here.\r\n  function decodeEntities(str) {\r\n    if (typeof str !== 'string') return String(str ?? '');\r\n    _decodeEl.innerHTML = str;\r\n    return _decodeEl.value.replace(/<[^>]*>/g, '');\r\n  }\r\n\r\n  const NON_SCORED_TYPES = new Set(['survey', 'word_cloud', 'poll']);\r\n\r\n  // Convert Kahoot's payload into the simpler question shape the rest of the extension expects.\r\n  function parseQuestionContent(raw) {\r\n    try {\r\n      const content = typeof raw === 'string' ? JSON.parse(raw) : raw;\r\n      if (!content.title && !content.question) return;\r\n\r\n      if (NON_SCORED_TYPES.has(content.type)) {\r\n        kaiSend('kahootNonScoredQuestion', { type: content.type });\r\n        return;\r\n      }\r\n\r\n      if (!ANSWERABLE_TYPES.has(content.type)) return;\r\n\r\n      const isPin = PIN_TYPES.has(content.type);\r\n      const isJumble = JUMBLE_TYPES.has(content.type);\r\n      const isSlider = SLIDER_TYPES.has(content.type);\r\n      const isOpenEnded = OPEN_ENDED_TYPES.has(content.type);\r\n\r\n      let choices = [];\r\n      let sliderConfig = null;\r\n\r\n      if (isSlider) {\r\n\r\n        const range = content.range || content.slider || {};\r\n        sliderConfig = {\r\n          min: range.min ?? content.min ?? null,\r\n          max: range.max ?? content.max ?? null,\r\n          step: range.step ?? content.step ?? null,\r\n          unit: range.unit ?? content.unit ?? ''\r\n        };\r\n        log('Slider config from WS:', JSON.stringify(sliderConfig));\r\n\r\n      } else if (isJumble) {\r\n        const rawChoices = content.choices || [];\r\n        choices = rawChoices.map(c => {\r\n          if (typeof c === 'string') return decodeEntities(c);\r\n          return decodeEntities(c.answer || c.text || c.label || String(c));\r\n        });\r\n\r\n        if (choices.length === 0 || choices.every(c => !c)) {\r\n          let i = 0;\r\n          while (true) {\r\n            const el = document.querySelector(`[data-functional-selector=\"question-choice-text-${i}\"]`);\r\n            if (!el) break;\r\n            choices.push(el.textContent?.trim() || '');\r\n            i++;\r\n          }\r\n        }\r\n        log('Jumble tiles:', choices);\r\n        window.kahootWSTiles = [...choices];\r\n        if (choices.length === 0) return;\r\n\r\n      } else if (!isPin && !isSlider && !isOpenEnded) {\r\n        const rawChoices = content.choices || [];\r\n        choices = rawChoices.map(c => {\r\n          if (typeof c === 'string') return decodeEntities(c);\r\n          let text = c.answer || c.text || c.label || '';\r\n          if (typeof text === 'string' && text.trim()) return decodeEntities(text);\r\n          const alt = c.imageMetadata?.altText || c.alt || c.description || '';\r\n          if (alt) return decodeEntities(alt);\r\n          return '';\r\n        });\r\n\r\n        const hasImages = choices.some(c => c === '') &&\r\n          rawChoices.some(c => typeof c === 'object' && (c.image || c.imageUrl || c.media?.image || c.media?.url));\r\n        if (hasImages) {\r\n          choices = choices.map((c, i) => c || `Image ${i + 1}`);\r\n        }\r\n        if (choices.length === 0) return;\r\n      }\r\n\r\n      let imageUrl = content.image || content.media?.image || content.media?.url || null;\r\n      if (isPin) log('Pin image from WS:', imageUrl || '(none, will try DOM)');\r\n\r\n      const question = {\r\n        title: decodeEntities(content.title || content.question),\r\n        choices: (isPin || isSlider || isOpenEnded) ? [] : choices,\r\n        type: content.type,\r\n        questionIndex: content.questionIndex ?? window.kahootQuestionIndex,\r\n        imageUrl,\r\n        ...(isSlider && sliderConfig ? { sliderConfig } : {})\r\n      };\r\n\r\n      if (question.questionIndex !== window.kahootQuestionIndex) pendingAcks.clear();\r\n      window.kahootQuestionIndex = question.questionIndex;\r\n      kaiSend('kahootQuestionParsed', question);\r\n    } catch (e) { console.debug(TAG, 'Question parse error:', e.message); }\r\n  }\r\n\r\n  // Build answer packets that match Kahoot's own controller messages closely enough to be accepted.\r\n  function makePayload(contentObj) {\r\n    const { kahootGameId: gameid, kahootClientId: clientId } = window;\r\n    window.kahootMessageId++;\r\n    return [{\r\n      id: String(window.kahootMessageId),\r\n      channel: '/service/controller',\r\n      data: {\r\n        gameid, type: 'message', host: 'kahoot.it',\r\n        id: window.kahootDataId,\r\n        content: JSON.stringify(contentObj)\r\n      },\r\n      clientId, ext: {}\r\n    }];\r\n  }\r\n\r\n  // content.js owns the status chip, so tell it what happened to each answer\r\n  // packet: written to the socket or not, then acked by the server or not.\r\n  const pendingAcks = new Set();\r\n  const reportPacket = detail => kaiSend('kaihootPacket', detail);\r\n\r\n  // Bail if the socket isn't ready. Better to skip than send junk.\r\n  function wsSend(payload) {\r\n    const ws = window.__kahootWS;\r\n    if (!ws || ws.readyState !== OldWebSocket.OPEN || !window.kahootGameId || !window.kahootClientId) {\r\n      warn('Cannot send - WS not ready');\r\n      reportPacket({ sent: false });\r\n      return false;\r\n    }\r\n    ws.send(JSON.stringify(payload));\r\n    pendingAcks.add(payload[0].id);\r\n    reportPacket({ sent: true });\r\n    return true;\r\n  }\r\n\r\n  // These helpers keep the quiz and multi-select answer packets tiny.\r\n  window.sendAutoClickMessage = function (choice) {\r\n    wsSend(makePayload({ type: 'quiz', choice, questionIndex: window.kahootQuestionIndex }));\r\n  };\r\n\r\n  window.sendMultiSelectMessage = function (choices) {\r\n    wsSend(makePayload({ type: 'multiple_select_quiz', choice: choices, questionIndex: window.kahootQuestionIndex }));\r\n  };\r\n\r\n  // Pin placement has to respect the SVG viewBox, not just the rendered pixel box.\r\n  function getPinSvgPlacement(svgEl, x, y) {\r\n    const imgEl = svgEl.querySelector('[data-functional-selector=\"media-container__media-image\"]') || svgEl.querySelector('image');\r\n    const viewBoxValues = String(svgEl.getAttribute('viewBox') || '').trim().split(/[\\s,]+/).map(Number);\r\n    const hasViewBox = viewBoxValues.length === 4 && viewBoxValues.every(Number.isFinite);\r\n    const [minX, minY, vbWidth, vbHeight] = hasViewBox ? viewBoxValues : [0, 0, svgEl.viewBox?.baseVal?.width || 0, svgEl.viewBox?.baseVal?.height || 0];\r\n    const imgX = parseFloat(imgEl?.getAttribute('x') || String(minX || 0));\r\n    const imgY = parseFloat(imgEl?.getAttribute('y') || String(minY || 0));\r\n    const imgWidth = parseFloat(imgEl?.getAttribute('width') || String(vbWidth || 0));\r\n    const imgHeight = parseFloat(imgEl?.getAttribute('height') || String(vbHeight || 0));\r\n\r\n    const svgX = imgX + (Math.max(0, Math.min(100, x)) / 100) * (imgWidth || vbWidth || 1);\r\n    const svgY = imgY + (Math.max(0, Math.min(100, y)) / 100) * (imgHeight || vbHeight || 1);\r\n\r\n    let clientX, clientY;\r\n    const ctm = svgEl.getScreenCTM();\r\n    if (ctm && typeof svgEl.createSVGPoint === 'function') {\r\n      const pt = svgEl.createSVGPoint();\r\n      pt.x = svgX;\r\n      pt.y = svgY;\r\n      const sp = pt.matrixTransform(ctm);\r\n      clientX = sp.x;\r\n      clientY = sp.y;\r\n    } else {\r\n      const rect = svgEl.getBoundingClientRect();\r\n      const screenBaseX = hasViewBox ? minX : imgX;\r\n      const screenBaseY = hasViewBox ? minY : imgY;\r\n      const screenW = (hasViewBox ? vbWidth : imgWidth) || rect.width || 1;\r\n      const screenH = (hasViewBox ? vbHeight : imgHeight) || rect.height || 1;\r\n      clientX = rect.left + ((svgX - screenBaseX) / screenW) * rect.width;\r\n      clientY = rect.top + ((svgY - screenBaseY) / screenH) * rect.height;\r\n    }\r\n\r\n    return {\r\n      normalizedX: Math.max(0, Math.min(1, x / 100)),\r\n      normalizedY: Math.max(0, Math.min(1, y / 100)),\r\n      svgX,\r\n      svgY,\r\n      clientX,\r\n      clientY,\r\n    };\r\n  }\r\n\r\n  // React state updates are the cleanest path when Kahoot exposes the right internals.\r\n  function applyPinViaReact(svgEl, placement) {\r\n    const fiberKey = Object.keys(svgEl).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));\r\n    if (!fiberKey) return false;\r\n\r\n    let fiber = svgEl[fiberKey];\r\n    let depth = 0;\r\n    while (fiber && depth < 40) {\r\n      if (fiber.memoizedProps?.setPinValue) {\r\n        fiber.memoizedProps.setPinValue({ x: placement.normalizedX, y: placement.normalizedY });\r\n        log('setPinValue called at depth', depth);\r\n        return true;\r\n      }\r\n      if (fiber.stateNode?.setPinValue) {\r\n        fiber.stateNode.setPinValue({ x: placement.normalizedX, y: placement.normalizedY });\r\n        return true;\r\n      }\r\n      fiber = fiber.return;\r\n      depth++;\r\n    }\r\n\r\n    fiber = svgEl[fiberKey];\r\n    depth = 0;\r\n    while (fiber && depth < 40) {\r\n      let hook = fiber.memoizedState;\r\n      while (hook) {\r\n        const val = hook.memoizedState;\r\n        if (val && typeof val === 'object' && ('x' in val || 'pinX' in val) && hook.queue?.dispatch) {\r\n          if ('pinX' in val) hook.queue.dispatch({ pinX: placement.normalizedX, pinY: placement.normalizedY });\r\n          else hook.queue.dispatch({ x: placement.normalizedX, y: placement.normalizedY });\r\n          return true;\r\n        }\r\n        hook = hook.next;\r\n      }\r\n      fiber = fiber.return;\r\n      depth++;\r\n    }\r\n\r\n    return false;\r\n  }\r\n\r\n  // Pointer events stay as a fallback for layouts where the React shortcut is missing.\r\n  function applyPinViaPointer(svgEl, placement) {\r\n    const { clientX, clientY } = placement;\r\n    const propsKey = Object.keys(svgEl).find(k => k.startsWith('__reactProps$'));\r\n    if (propsKey) {\r\n      const props = svgEl[propsKey];\r\n      const fakeEvt = {\r\n        clientX, clientY, pageX: clientX + window.scrollX, pageY: clientY + window.scrollY,\r\n        button: 0, buttons: 1, preventDefault() {}, stopPropagation() {}, persist() {},\r\n        target: svgEl, currentTarget: svgEl,\r\n        nativeEvent: new MouseEvent('mousedown', { clientX, clientY, bubbles: true }),\r\n        type: 'mousedown'\r\n      };\r\n      if (props.onMouseDown) props.onMouseDown(fakeEvt);\r\n      if (props.onMouseUp) { fakeEvt.type = 'mouseup'; props.onMouseUp(fakeEvt); }\r\n    }\r\n\r\n    const evtInit = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0, buttons: 1 };\r\n    svgEl.dispatchEvent(new MouseEvent('mousedown', evtInit));\r\n    svgEl.dispatchEvent(new MouseEvent('mouseup', evtInit));\r\n    svgEl.dispatchEvent(new MouseEvent('click', evtInit));\r\n  }\r\n\r\n  // Content.js sends this event after it decides whether Pin should auto-place or just highlight.\r\n  window.addEventListener('autoPinAnswer', function (event) {\r\n    const d = kaiDetail(event); if (!d) return;\r\n    const { x, y } = d;\r\n    log('Pin:', x + '%,', y + '%');\r\n\r\n    const svgEl = document.querySelector('[data-functional-selector=\"pin-input-svg\"]');\r\n    if (!svgEl) { warn('Pin SVG not found'); return; }\r\n\r\n    const placement = getPinSvgPlacement(svgEl, x, y);\r\n    let pinSet = applyPinViaReact(svgEl, placement);\r\n\r\n    if (!pinSet) {\r\n      applyPinViaPointer(svgEl, placement);\r\n      pinSet = true;\r\n      log('Pin fallback: pointer placement used');\r\n    }\r\n\r\n    wsSend(makePayload({\r\n      type: 'pin_it', pinX: placement.normalizedX, pinY: placement.normalizedY,\r\n      questionIndex: window.kahootQuestionIndex\r\n    }));\r\n\r\n    log('Pin complete, setPinValue=' + pinSet + `, svg=(${placement.svgX.toFixed(2)}, ${placement.svgY.toFixed(2)})`);\r\n\r\n    setTimeout(() => {\r\n      const btn = document.querySelector('button[data-functional-selector=\"pin-answer-submit\"]')\r\n                || document.querySelector('button[data-functional-selector*=\"submit\"]');\r\n      if (btn) {\r\n        btn.click();\r\n        log('Pin submit clicked');\r\n      } else {\r\n        log('Pin submit button not found');\r\n      }\r\n    }, pinSet ? 220 : 320);\r\n  });\r\n\r\n  // Single-answer auto-click path.\r\n  window.addEventListener('autoClickAnswer', e => window.sendAutoClickMessage(kaiDetail(e)));\r\n\r\n  // Multi-select auto-click path.\r\n  window.addEventListener('autoClickMultiSelect', e => window.sendMultiSelectMessage(kaiDetail(e)));\r\n\r\n  // The packet is the submission; the React reorder + Submit click only mirrors it in the page.\r\n  window.addEventListener('autoJumbleAnswer', function (event) {\r\n    const d = kaiDetail(event); if (!d) return;\r\n    const { answerWord, autoClick } = d;\r\n    log('Jumble answer:', answerWord, 'autoClick:', autoClick);\r\n\r\n    if (!autoClick) {\r\n      log('AutoClick off - skipping WS and React for jumble');\r\n      return;\r\n    }\r\n\r\n    const wsTiles = window.kahootWSTiles || [];\r\n    log('WS tiles:', wsTiles);\r\n    if (wsTiles.length === 0 || !answerWord) return;\r\n\r\n    const wsOrder = computeTileOrder(answerWord, wsTiles);\r\n    if (wsOrder) {\r\n      log('WS order:', wsOrder, '→', wsOrder.map(i => wsTiles[i]).join(''));\r\n      wsSend(makePayload({ type: 'jumble', choice: wsOrder, answer: wsOrder, sequence: wsOrder, questionIndex: window.kahootQuestionIndex }));\r\n    }\r\n\r\n    // content.js already waited for the tiles. The arranger class is a CSS-module\r\n    // name that drifts between builds, so fall back to a tile as the fiber anchor.\r\n    const arrangerEl = document.querySelector('[class*=\"arranger__Container\"]')\r\n      || document.querySelector('[data-functional-selector=\"question-choice-text-0\"]');\r\n    if (!arrangerEl) {\r\n      log('No jumble tiles in the page - content.js falls back to DOM clicks');\r\n      return;\r\n    }\r\n\r\n    const domLabels = [];\r\n    let i = 0;\r\n    while (true) {\r\n      const el = document.querySelector(`[data-functional-selector=\"question-choice-text-${i}\"]`);\r\n      if (!el) break;\r\n      domLabels.push(el.textContent?.trim() || '');\r\n      i++;\r\n    }\r\n\r\n    const domOrder = computeTileOrder(answerWord, domLabels);\r\n    if (!domOrder) { warn('Could not compute DOM order'); return; }\r\n    log('DOM labels:', domLabels, 'DOM order:', domOrder);\r\n\r\n    let reactReordered = false;\r\n    const fk = Object.keys(arrangerEl).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));\r\n    if (fk) {\r\n      let f = arrangerEl[fk], depth = 0;\r\n      while (f && depth < 40) {\r\n        if (f.memoizedProps?.setOrder) {\r\n          try { f.memoizedProps.setOrder(domOrder); reactReordered = true; } catch (_) {}\r\n        }\r\n        let hook = f.memoizedState, hi = 0;\r\n        while (hook) {\r\n          const val = hook.memoizedState;\r\n          if (Array.isArray(val) && val.length === domLabels.length && val.every(v => typeof v === 'number')) {\r\n            if (hook.queue?.dispatch) {\r\n              hook.queue.dispatch(domOrder);\r\n              reactReordered = true;\r\n            }\r\n          }\r\n          hook = hook.next; hi++;\r\n        }\r\n        if (reactReordered) break;\r\n        f = f.return; depth++;\r\n      }\r\n    }\r\n\r\n    if (reactReordered) {\r\n      log('React state reordered');\r\n      let attempts = 0;\r\n      function trySubmit() {\r\n        attempts++;\r\n        const btn = findSubmitButton();\r\n        if (btn) {\r\n          btn.click();\r\n          const pk = Object.keys(btn).find(k => k.startsWith('__reactProps$'));\r\n          if (pk && btn[pk]?.onClick) {\r\n            try { btn[pk].onClick({ preventDefault() {}, stopPropagation() {}, persist() {}, target: btn, currentTarget: btn, type: 'click', nativeEvent: new MouseEvent('click') }); } catch (_) {}\r\n          }\r\n        } else if (attempts < 15) {\r\n          setTimeout(trySubmit, 500);\r\n        }\r\n      }\r\n      setTimeout(trySubmit, 600);\r\n      // Only now does this file own the page-side submit; otherwise content.js clicks the tiles.\r\n      window.dispatchEvent(new CustomEvent('kaihootJumbleHandled'));\r\n    }\r\n  });\r\n\r\n  // Send the slider answer as soon as we know it. UI updates can happen a moment later.\r\n  window.addEventListener('sliderWSSend', function (event) {\r\n    const d = kaiDetail(event); if (!d) return;\r\n    const { value } = d;\r\n    log('Slider early WS:', value);\r\n    wsSend(makePayload({\r\n      type: 'slider',\r\n      choice: value,\r\n      questionIndex: window.kahootQuestionIndex\r\n    }));\r\n  });\r\n\r\n  // Slider inputs need a value write plus the events React listens for.\r\n  window.addEventListener('autoSliderAnswer', function (event) {\r\n    const d = kaiDetail(event); if (!d) return;\r\n    const { value, autoClick, skipWS } = d;\r\n    log('Slider answer:', value, 'autoClick:', autoClick, 'skipWS:', !!skipWS);\r\n\r\n    const rangeInput = document.querySelector('input[data-functional-selector=\"slider-scale\"]');\r\n    if (!rangeInput) {\r\n      warn('Slider range input not found');\r\n      return;\r\n    }\r\n\r\n    const rawMin = parseFloat(rangeInput.min);\r\n    const rawMax = parseFloat(rangeInput.max);\r\n    const rawStep = parseFloat(rangeInput.step);\r\n    const min = isNaN(rawMin) ? 0 : rawMin;\r\n    const max = isNaN(rawMax) ? 100 : rawMax;\r\n    const step = isNaN(rawStep) ? 1 : rawStep;\r\n    const snapped = min + Math.round((value - min) / step) * step;\r\n    const clamped = Math.max(min, Math.min(max, snapped));\r\n    log(`Slider: target=${value}, snapped=${clamped} (min=${min}, max=${max}, step=${step})`);\r\n\r\n    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;\r\n    if (nativeSetter) {\r\n      nativeSetter.call(rangeInput, clamped);\r\n    } else {\r\n      rangeInput.value = clamped;\r\n    }\r\n\r\n    rangeInput.dispatchEvent(new Event('input', { bubbles: true }));\r\n    rangeInput.dispatchEvent(new Event('change', { bubbles: true }));\r\n\r\n    if (!autoClick) {\r\n      log('AutoClick off - slider value set but not submitting');\r\n      return;\r\n    }\r\n\r\n    if (!skipWS) {\r\n      wsSend(makePayload({\r\n        type: 'slider',\r\n        choice: clamped,\r\n        questionIndex: window.kahootQuestionIndex\r\n      }));\r\n      log('WS OUT: slider', JSON.stringify({ type: 'slider', choice: clamped }));\r\n    }\r\n\r\n    (function trySliderSubmit(attempt) {\r\n      const btn = document.querySelector('button[data-functional-selector=\"slider-submit\"]')\r\n                || findSubmitButton();\r\n      if (btn && !btn.disabled) {\r\n        btn.click();\r\n        log('Slider submit clicked');\r\n      } else if (attempt < 8) {\r\n        setTimeout(() => trySliderSubmit(attempt + 1), 250);\r\n      } else {\r\n        log('Slider submit button not found');\r\n      }\r\n    })(0);\r\n  });\r\n\r\n  // Submit button selectors drift between Kahoot builds, so keep this finder broad.\r\n  function findSubmitButton() {\r\n    for (const sel of [\r\n      '[data-functional-selector=\"submit-button\"]',\r\n      '[data-functional-selector=\"multi-select-submit-button\"]',\r\n      '[data-functional-selector=\"multi-select-submit\"]',\r\n      '[data-functional-selector=\"jumble-submit-button\"]',\r\n      '[data-functional-selector=\"slider-submit\"]',\r\n      '[data-functional-selector=\"text-answer-submit\"]',\r\n      '[data-functional-selector=\"pin-answer-submit\"]',\r\n      '[data-functional-selector=\"confirm\"]',\r\n      '[data-functional-selector*=\"submit\"]',\r\n      'button[type=\"submit\"]'\r\n    ]) {\r\n      const btn = document.querySelector(sel);\r\n      if (btn && !btn.disabled && btn.offsetParent !== null) return btn;\r\n    }\r\n    for (const btn of document.querySelectorAll('button')) {\r\n      const text = btn.textContent.trim().toLowerCase();\r\n      if (['submit', 'confirm', 'done', 'check', '提交', '送出', '確認'].includes(text) && !btn.disabled && btn.offsetParent !== null) return btn;\r\n    }\r\n    return null;\r\n  }\r\n\r\n  // Same tile-order logic as the shared helper, duplicated here because the page context is not a module.\r\n  const TILE_NORM_STRICT = s => s.toLowerCase().replace(/\\s/g, '');\r\n  const TILE_NORM_LOOSE = s => s.normalize('NFKC').toLowerCase().replace(/[^\\p{L}\\p{N}]/gu, '');\r\n  function computeTileOrder(answer, tiles) {\r\n    return tileOrderWith(answer, tiles, TILE_NORM_STRICT) || tileOrderWith(answer, tiles, TILE_NORM_LOOSE);\r\n  }\r\n  function tileOrderWith(answer, tiles, norm) {\r\n    const answerLower = norm(String(answer || ''));\r\n    // Drop blank tiles but give up if normalizing would erase a real one.\r\n    const all = (tiles || []).map((t, i) => ({ idx: i, blank: !String(t || '').trim(), text: norm(String(t || '')) }));\r\n    if (all.some(e => !e.blank && !e.text)) return null;\r\n    const real = all.filter(e => e.text.length > 0);\r\n    const used = new Set(), order = [];\r\n    let pos = 0;\r\n\r\n    while (pos < answerLower.length && order.length < real.length) {\r\n      let found = false;\r\n      const candidates = real.filter(e => !used.has(e.idx)).sort((a, b) => b.text.length - a.text.length);\r\n      for (const c of candidates) {\r\n        if (answerLower.startsWith(c.text, pos)) {\r\n          order.push(c.idx); used.add(c.idx); pos += c.text.length; found = true; break;\r\n        }\r\n      }\r\n      if (!found) break;\r\n    }\r\n    if (order.length === real.length && pos === answerLower.length) return order;\r\n\r\n    if (real.length > 8) return null;\r\n    const textOf = new Map(real.map(e => [e.idx, e.text]));\r\n    function permute(remaining, current) {\r\n      if (remaining.length === 0) return current.map(i => textOf.get(i)).join('') === answerLower ? current : null;\r\n      for (let j = 0; j < remaining.length; j++) {\r\n        const next = [...current, remaining[j]];\r\n        if (!answerLower.startsWith(next.map(i => textOf.get(i)).join(''))) continue;\r\n        const result = permute([...remaining.slice(0, j), ...remaining.slice(j + 1)], next);\r\n        if (result) return result;\r\n      }\r\n      return null;\r\n    }\r\n    return permute(real.map(e => e.idx), []);\r\n  }\r\n\r\n  // Type open-ended answers character by character so controlled inputs do not drop updates.\r\n  window.addEventListener('autoTypeAnswer', async function (event) {\r\n    const d = kaiDetail(event); if (!d) return;\r\n    const { answer, autoClick } = d;\r\n    log('Open-ended answer:', answer, 'autoClick:', autoClick);\r\n\r\n    const input = document.querySelector('input[data-functional-selector=\"text-answer-input\"]');\r\n    if (!input) {\r\n      warn('Open-ended input not found');\r\n      return;\r\n    }\r\n\r\n    const rawMaxLen = parseInt(input.getAttribute('maxlength'), 10);\r\n    const maxLen = (rawMaxLen > 0) ? rawMaxLen : 20;\r\n    const trimmed = answer.slice(0, maxLen);\r\n\r\n    input.focus();\r\n\r\n    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;\r\n\r\n    for (let i = 0; i < trimmed.length; i++) {\r\n      const char = trimmed[i];\r\n      const currentVal = trimmed.slice(0, i + 1);\r\n\r\n      if (nativeSetter) {\r\n        nativeSetter.call(input, currentVal);\r\n      } else {\r\n        input.value = currentVal;\r\n      }\r\n\r\n      input.dispatchEvent(new KeyboardEvent('keydown', { key: char, bubbles: true }));\r\n      input.dispatchEvent(new InputEvent('input', {\r\n        bubbles: true,\r\n        cancelable: true,\r\n        inputType: 'insertText',\r\n        data: char\r\n      }));\r\n      input.dispatchEvent(new KeyboardEvent('keyup', { key: char, bubbles: true }));\r\n\r\n      if (i < trimmed.length - 1) await new Promise(r => setTimeout(r, 12));\r\n    }\r\n\r\n    log('Open-ended typed:', input.value, '(expected:', trimmed + ')');\r\n\r\n    // Some React inputs need a change event or blur to validate the value.\r\n    input.dispatchEvent(new Event('change', { bubbles: true }));\r\n\r\n    if (!autoClick) {\r\n      log('AutoClick off - answer typed but not submitting');\r\n      return;\r\n    }\r\n\r\n    for (let i = 0; i < 20; i++) {\r\n      const btn = document.querySelector('button[data-functional-selector=\"text-answer-submit\"]')\r\n                || findSubmitButton();\r\n      if (btn && !btn.disabled) {\r\n        btn.click();\r\n        log('Open-ended submit clicked');\r\n        return;\r\n      }\r\n      await new Promise(r => setTimeout(r, 150));\r\n    }\r\n    log('Open-ended submit button not found/enabled after polling');\r\n  });\r\n\r\n  // If you see this log, the page hook is live.\r\n  log('Injected - listening');\r\n})();\r\n";

/* ===== orchestrator (content.js) ===== */
// Main content script. It watches the page, keeps a little bit of state, and
// delegates the raw WebSocket work to injected.js.

'use strict';

// Let the script run inside embedded Kahoot iframes too, but avoid double init
// if the browser reinjects the same frame.
if (window.__kAIhootContentLoaded) {
  console.log('%c[kAIhoot]', 'color:#10b981;font-weight:bold', 'Content script already loaded in this frame');
} else {
  window.__kAIhootContentLoaded = true;

// Inject the page-context script before Kahoot starts talking over WebSocket.
const script = document.createElement('script');
script.textContent = INJECTED_SRC;
(document.head || document.documentElement).appendChild(script);
script.remove();

// Local state is small on purpose. The content script gets torn down often.
const TAG = '[kAIhoot]';
const STYLE = 'color:#10b981;font-weight:bold';
const log = (...args) => console.log(`%c${TAG}`, STYLE, ...args);
const warn = (...args) => console.warn(`%c${TAG}`, STYLE, ...args);
// CustomEvent detail must survive the content<->page world boundary. Firefox hides
// each side's objects from the other's script, so pass plain JSON strings.
const kaiSend = (name, data) => window.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(data) }));
const kaiDetail = (event) => { try { return JSON.parse(event.detail); } catch (_) { return null; } };

let currentQuestion = null;
let currentAnswer = null;
let lastSentHash = null;
let lastSentTitle = null;
let loadingEndsAt = 0;
let statusEl = null;
let activeToasts = [];
let submitNonce = 0;
let activeTimerHandle = null;
let lastBackendSendAt = 0;
// What injected.js reports about this question's answer packet (written? acked?).
let packet = { sent: false, acked: false, rejected: false };
window.addEventListener('kaihootPacket', e => { const d = kaiDetail(e); if (d) Object.assign(packet, d); });
const MIN_SEND_INTERVAL_MS = 1500; // real Kahoot questions never arrive faster

let cachedSettings = {
  highlightOption: true,
  autoClickOption: true,
  pinHighlightOption: true,
  pinAutoClickOption: false,
  answerDelay: 0,
  silentMode: false
};

const matching = globalThis.kAIhootMatching;
const domAdapter = globalThis.kAIhootDomAdapter;

// Keep the latest settings in memory so the UI handlers do not keep hitting storage.
function refreshSettings() {
  return new Promise(resolve => {
    chrome.storage.sync.get(
      ['highlightOption', 'autoClickOption', 'pinHighlightOption', 'pinAutoClickOption', 'answerDelay', 'silentMode'],
      s => {
        cachedSettings = {
          highlightOption: s.highlightOption !== false,
          autoClickOption: s.autoClickOption !== false,
          pinHighlightOption: s.pinHighlightOption !== false,
          pinAutoClickOption: !!s.pinAutoClickOption,
          answerDelay: s.answerDelay ?? 0,
          silentMode: !!s.silentMode
        };
        resolve(cachedSettings);
      }
    );
  });
}

chrome.storage.onChanged.addListener((changes, ns) => {
  if (ns !== 'sync') return;
  if ('highlightOption' in changes) cachedSettings.highlightOption = changes.highlightOption.newValue !== false;
  if ('autoClickOption' in changes) cachedSettings.autoClickOption = changes.autoClickOption.newValue !== false;
  if ('pinHighlightOption' in changes) cachedSettings.pinHighlightOption = changes.pinHighlightOption.newValue !== false;
  if ('pinAutoClickOption' in changes) cachedSettings.pinAutoClickOption = !!changes.pinAutoClickOption.newValue;
  if ('answerDelay' in changes) cachedSettings.answerDelay = changes.answerDelay.newValue ?? 0;
  if ('silentMode' in changes) cachedSettings.silentMode = !!changes.silentMode.newValue;
  if (changes.silentMode?.newValue) {
    removeStatusIndicator();
    removeTimerOverlay();
    cleanupOverlays();
  }
});

// Small status chip in the corner so the user can see what the bot is doing.
function createStatusIndicator() {
  if (statusEl || cachedSettings.silentMode) return;
  statusEl = document.createElement('div');
  statusEl.id = 'kaihoot-status';
  statusEl.style.cssText = `
    position:fixed; top:10px; right:10px;
    background:rgba(20,20,20,.88); color:#fff;
    padding:8px 14px; border-radius:10px; z-index:10000;
    font:600 12px/1.4 system-ui,sans-serif;
    max-width:320px; word-wrap:break-word;
    pointer-events:none; transition:opacity .3s;
    backdrop-filter:blur(8px);
    border:1px solid rgba(16,185,129,.3);
    box-shadow:0 4px 12px rgba(0,0,0,.4);
  `;
  statusEl.innerHTML = '<div id="kaihoot-status-main" style="display:flex;align-items:center;gap:6px">kAIhoot: Ready</div><div id="kaihoot-status-detail" style="font-weight:400;font-size:11px;opacity:.7;margin-top:3px;display:none"></div>';
  document.body?.appendChild(statusEl);
}

let thinkingDot = null;
function setThinking(on) {
  if (!statusEl) return;
  if (on && !thinkingDot) {
    thinkingDot = document.createElement('span');
    thinkingDot.style.cssText = 'width:6px;height:6px;border-radius:50%;background:#10b981;display:inline-block;animation:kaihoot-pulse 1s ease-in-out infinite;flex-shrink:0';
    statusEl.querySelector('#kaihoot-status-main')?.appendChild(thinkingDot);
  } else if (!on && thinkingDot) {
    thinkingDot.remove();
    thinkingDot = null;
  }
}

function updateStatus(msg, detail) {
  if (cachedSettings.silentMode) return;
  if (!statusEl) createStatusIndicator();
  if (!statusEl) return;
  const mainEl = statusEl.querySelector('#kaihoot-status-main');
  const detailEl = statusEl.querySelector('#kaihoot-status-detail');
  if (mainEl) mainEl.textContent = `kAIhoot: ${msg}`;
  // Pulse while waiting, stop when answer arrives
  const isWaiting = msg.includes('Sending') || msg.includes('Retrying');
  setThinking(isWaiting);
  if (detailEl) {
    if (detail) { detailEl.textContent = detail; detailEl.style.display = 'block'; }
    else detailEl.style.display = 'none';
  }
}

function removeStatusIndicator() { statusEl?.remove(); statusEl = null; thinkingDot = null; }

// Toasts are only for actionable failures. Normal progress stays in the status chip.
function showErrorToast(message) {
  if (cachedSettings.silentMode) return;
  while (activeToasts.length >= 3) { const old = activeToasts.shift(); old?.remove(); }
  const toast = document.createElement('div');
  toast.style.cssText = `
    position:fixed; top:${20 + activeToasts.length * 55}px; right:20px;
    background:#e74c3c; color:#fff;
    padding:12px 16px; border-radius:8px; z-index:9999;
    font:600 13px/1.3 system-ui,sans-serif;
    max-width:300px; box-shadow:0 4px 12px rgba(0,0,0,.3);
    animation: kaihoot-fadein .25s ease-out;
    pointer-events:none;
  `;
  toast.textContent = message;
  document.body?.appendChild(toast);
  activeToasts.push(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity .3s';
    setTimeout(() => { toast.remove(); activeToasts = activeToasts.filter(t => t !== toast); }, 300);
  }, 4500);
}

// Hash question title and choices together so retries do not double-send the same prompt.
function questionHash(q) { return JSON.stringify({ t: q.title, c: q.choices, i: q.questionIndex }); }

function broadcastToPopup(action, data = {}) {
  try { chrome.runtime.sendMessage({ action, ...data }).catch(() => {}); } catch (_) {}
}

// The background worker owns the OpenAI request. The content script only sends context.
function sendQuestionToBackend(question) {
  lastSentHash = questionHash(question);
  const shortQ = question.title.length > 60 ? question.title.slice(0, 57) + '...' : question.title;
  updateStatus('Sending to AI...', shortQ);
  broadcastToPopup('updateQuestion', { question: { title: question.title, type: question.type, choices: question.choices || [] } });
  chrome.runtime.sendMessage({ action: 'processQuestion', question: { ...question, qid: submitNonce } }, () => {
    if (chrome.runtime.lastError) {
      updateStatus('Error: ' + chrome.runtime.lastError.message);
      lastSentHash = null; lastSentTitle = null;
    }
  });
}

// Most tab-side actions come back through this single message handler.
chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  // An answer (or error) for an earlier question must never be applied to this one:
  // consecutive true/false questions have identical choices.
  if (request.qid != null && request.qid !== submitNonce) {
    log(`Dropping ${request.action} for an earlier question`);
    sendResponse({ success: false });
    return true;
  }
  switch (request.action) {
    case 'highlightAnswer': {
      if (currentQuestion) lastSentHash = questionHash(currentQuestion);

      const answersFromAI = request.answers || [];

      const currentChoices = currentQuestion?.choices || [];
      if (currentChoices.length > 0 && answersFromAI.length > 0) {
        const validAnswerSet = matching.validateAnswerSet(currentChoices, answersFromAI, !!request.isMultiSelect);
        if (!validAnswerSet) {
          warn('Stale or ambiguous answer rejected:', answersFromAI, 'vs choices:', currentChoices);
          sendResponse({ success: false });
          break;
        }
      }

      currentAnswer = answersFromAI.join(', ');
      const shortA = currentAnswer.length > 60 ? currentAnswer.slice(0, 57) + '...' : currentAnswer;
      const timing = request.elapsed ? ` (${request.elapsed})` : '';
      updateStatus(`Answer received ✅${timing}`, shortA);
      broadcastToPopup('updateAnswer', { answer: currentAnswer });
      cleanupOverlays();
      log('Answers from AI:', JSON.stringify(answersFromAI), 'multiSelect:', request.isMultiSelect);
      highlightAnswers(answersFromAI, request.isMultiSelect, request.options);
      sendResponse({ success: true });
      break;
    }

    case 'getQuestion':
      sendResponse({ question: currentQuestion, answer: currentAnswer });
      break;

    case 'showError':
      updateStatus('Error ❌', request.message);
      showErrorToast(request.message);
      sendResponse({ success: true });
      // No automatic re-send: the service worker already retries transient API
      // failures internally, and a second full round would blow past the
      // question's time window (and pile onto a rate limit). Alt+K re-triggers.
      lastSentHash = null; lastSentTitle = null;
      break;

    case 'manualAnswer':
      if (!currentQuestion) {
        updateStatus('No active question');
        sendResponse({ success: false, message: 'No active question' });
        break;
      }
      lastSentHash = null;
      updateStatus('Manual retry...', currentQuestion.title);
      sendQuestionToBackend(currentQuestion);
      sendResponse({ success: true });
      break;

    case 'getPinImageUrl':
      sendResponse({ imageUrl: extractPinImageUrl() });
      break;

    case 'getQuestionImageUrl':
      sendResponse({ imageUrl: extractQuestionImageUrl() });
      break;

    case 'placePin': {
      if (currentQuestion) lastSentHash = questionHash(currentQuestion);
      currentAnswer = `📍 ${request.coords.x.toFixed(1)}%, ${request.coords.y.toFixed(1)}%`;
      updateStatus(`Pin answer ✅${request.elapsed ? ` (${request.elapsed})` : ''}`, currentAnswer);
      broadcastToPopup('updateAnswer', { answer: currentAnswer });
      placePinOnSvg(request.coords, request.options);
      sendResponse({ success: true });
      break;
    }

    case 'reorderJumble': {
      if (currentQuestion) lastSentHash = questionHash(currentQuestion);
      currentAnswer = `🧩 ${request.answerWord}`;
      updateStatus(`Jumble answer ✅${request.elapsed ? ` (${request.elapsed})` : ''}`, currentAnswer);
      broadcastToPopup('updateAnswer', { answer: currentAnswer });
      solveJumbleFromDOM(request.answerWord, request.options);
      sendResponse({ success: true });
      break;
    }

    case 'setSlider': {
      if (currentQuestion) lastSentHash = questionHash(currentQuestion);
      currentAnswer = `🎚️ ${request.value}`;
      updateStatus(`Slider answer ✅${request.elapsed ? ` (${request.elapsed})` : ''}`, currentAnswer);
      broadcastToPopup('updateAnswer', { answer: currentAnswer });
      solveSliderFromDOM(request.value, request.options);
      sendResponse({ success: true });
      break;
    }

    case 'typeOpenEnded': {
      if (currentQuestion) lastSentHash = questionHash(currentQuestion);
      currentAnswer = `✏️ ${request.answer}`;
      updateStatus(`Open-ended answer ✅${request.elapsed ? ` (${request.elapsed})` : ''}`, currentAnswer);
      broadcastToPopup('updateAnswer', { answer: currentAnswer });
      dispatchOpenEndedAnswer(request.answer, request.options);
      sendResponse({ success: true });
      break;
    }
  }
  return true;
});

window.addEventListener('kahootGameReset', () => {
  log('Game reset - clearing state');
  currentQuestion = null;
  currentAnswer = null;
  lastSentHash = null; lastSentTitle = null;
  submitNonce++;
  cleanupOverlays();
  removeStatusIndicator();
  removeTimerOverlay();
});

window.addEventListener('kahootNonScoredQuestion', (event) => {
  log(`Non-scored question (${kaiDetail(event)?.type}) - clearing status`);
  removeStatusIndicator();
  cleanupOverlays();
});

(function watchNavigation() {
  const GAME_PATHS = ['/gameblock', '/getready', '/start'];
  let lastPath = location.pathname;

  setInterval(() => {
    const path = location.pathname;
    if (path === lastPath) return;
    lastPath = path;
    const inGame = GAME_PATHS.some(p => path.includes(p));
    if (!inGame && statusEl) {
      log(`Left game screen (${path}) - clearing status`);
      removeStatusIndicator();
      cleanupOverlays();
    }
  }, 2000);
})();

window.addEventListener('kahootQuestionParsed', async (event) => {
  const q = kaiDetail(event);
  if (!q?.title) return;

  const isPin = q.type === 'pin_it';
  const isJumble = q.type === 'jumble';
  const isSlider = q.type === 'slider';
  const isOpenEnded = q.type === 'open_ended';

  if (!isPin && !isJumble && !isSlider && !isOpenEnded && (!Array.isArray(q.choices) || q.choices.length === 0)) return;

  const incomingHash = questionHash({ title: q.title, choices: q.choices || [], questionIndex: q.questionIndex });
  if (lastSentHash === incomingHash) {
    log('Dedup: skipping duplicate WS event for "' + q.title.slice(0, 40) + '"');
    return;
  }

  if (lastSentTitle === q.title) {
    log('Dedup: already polling for "' + q.title.slice(0, 40) + '"');
    return;
  }
  lastSentTitle = q.title;
  // Bump the game-state token now (new distinct question) so a still-in-flight
  // answer for the previous question is stale and can't click this one's buttons.
  // A newer question mid-poll bumps it again; we detect that via myNonce and bail.
  submitNonce++;
  const myNonce = submitNonce;

  loadingEndsAt = 0;
  for (let i = 0; i < 10; i++) {
    const loadBar = document.querySelector('[data-functional-selector="loading-bar-progress"]');
    if (loadBar) {
      const cs = getComputedStyle(loadBar);
      const dur = parseFloat(cs.getPropertyValue('--animation-duration')) || 0;
      const del = parseFloat(cs.getPropertyValue('--animation-delay')) || 0;
      if (dur + del > 0) {

        const introBuffer = 1500;
        loadingEndsAt = Date.now() + dur + del + introBuffer;
        log(`Loading bar found: ${dur}+${del}+${introBuffer}ms buffer = ${dur + del + introBuffer}ms total`);
        break;
      }
    }
    await new Promise(r => setTimeout(r, 50));
  }

  cleanupOverlays();

  if (isJumble) {
    const domTiles = await pollForJumbleTiles();
    if (domTiles.length > 0) {
      q.choices = domTiles;
      log('Jumble tiles from DOM:', domTiles);
    } else if (!q.choices?.length) {
      warn('No jumble tiles found');
      lastSentTitle = null;
      return;
    }
  }

  if (isSlider) {
    const domSliderConfig = await probeSliderConfigFast();
    q.sliderConfig = {
      min: q.sliderConfig?.min ?? domSliderConfig?.min ?? null,
      max: q.sliderConfig?.max ?? domSliderConfig?.max ?? null,
      step: q.sliderConfig?.step ?? domSliderConfig?.step ?? null,
      unit: q.sliderConfig?.unit || domSliderConfig?.unit || ''
    };
    log('Slider config merged:', q.sliderConfig);
  }

  await refreshSettings();

  if (!isPin && !isJumble && !isSlider && !isOpenEnded && q.choices.some(c => !c || /^Image \d+$/.test(c))) {
    const labels = await pollForImageLabels(q.choices.length);
    if (labels.length === q.choices.length && labels.some(l => l && !/^Image \d+$/i.test(l))) {
      q.choices = labels;
      log('Image choices resolved:', labels);
    } else {
      log('Image labels not resolved, using placeholders:', q.choices);
    }
  }

  const postPollHash = questionHash({ title: q.title, choices: q.choices || [], questionIndex: q.questionIndex });
  if (lastSentHash === postPollHash) {
    log('Dedup: post-poll duplicate, skipping');
    lastSentTitle = null;
    return;
  }

  if (submitNonce !== myNonce) {
    log('Game state changed during resolve - dropping stale question');
    lastSentTitle = null;
    return;
  }

  // Rate-limit backend calls: any page script can dispatch a kahootQuestionParsed
  // event, so throttle how often we spend the user's OpenAI key. Real questions
  // never arrive this fast; this caps a forged-event credit-burn to a trickle.
  if (Date.now() - lastBackendSendAt < MIN_SEND_INTERVAL_MS) {
    log('Throttled: question arrived too soon after the previous one - ignoring');
    lastSentTitle = null;
    return;
  }
  lastBackendSendAt = Date.now();

  currentQuestion = { title: q.title, choices: q.choices || [], type: q.type, imageUrl: q.imageUrl, questionIndex: q.questionIndex, ...(q.sliderConfig ? { sliderConfig: q.sliderConfig } : {}) };
  currentAnswer = null;
  packet = { sent: false, acked: false, rejected: false };

  sendQuestionToBackend(q);
  // Release the in-flight title lock now that this question is dispatched, so a
  // LATER question that happens to reuse this exact title isn't silently skipped
  // (the lastSentHash guard above still dedups genuine repeats).
  lastSentTitle = null;
});

// Clear anything we drew for the previous question before the next one starts.
function cleanupOverlays() {
  document.querySelectorAll('.kaihoot-pin-crosshair, .kaihoot-jumble-badge, .kaihoot-checkmark').forEach(el => el.remove());
  for (const el of domAdapter.findAnswerElements()) {
    el.style.border = '';
    el.style.boxShadow = '';
    el.style.borderRadius = '';
    el.style.transition = '';
    el.style.position = '';
  }
  // Slider markers aren't answer elements, so clear the green ring we drew on them.
  document.querySelectorAll('.kaihoot-slider-marked').forEach(el => {
    el.style.border = '';
    el.style.boxShadow = '';
    el.style.borderRadius = '';
    el.style.transition = '';
    el.classList.remove('kaihoot-slider-marked');
  });
}

// Image answers usually show up later than text answers, so poll a bit before giving up.
function pollForImageLabels(expectedCount, attempt = 0) {

  return new Promise(resolve => {
    const tryExtract = () => {
      const elements = domAdapter.findAnswerElements();
      if (elements.length >= expectedCount) {
        const labels = elements.slice(0, expectedCount).map(el => domAdapter.cleanButtonText(el));
        const hasReal = labels.some(l => l.length > 0 && !/^image\s*\d+$/i.test(l));
        if (hasReal) { resolve(labels); return; }
      }
      if (attempt < 12) {
        setTimeout(() => pollForImageLabels(expectedCount, attempt + 1).then(resolve), 250);
      } else {

        const els = domAdapter.findAnswerElements();
        resolve(els.length > 0
          ? els.slice(0, expectedCount).map(el => domAdapter.cleanButtonText(el))
          : Array.from({ length: expectedCount }, (_, i) => `Image ${i + 1}`)
        );
      }
    };
    tryExtract();
  });
}

// WS slider data is not always complete. Read the DOM when it is already there.
function readSliderConfigFromDOM() {
  const input = document.querySelector('input[data-functional-selector="slider-scale"]');
  if (!input) return null;

  const rawMin = parseFloat(input.min);
  const rawMax = parseFloat(input.max);
  const rawStep = parseFloat(input.step);
  return {
    min: Number.isFinite(rawMin) ? rawMin : null,
    max: Number.isFinite(rawMax) ? rawMax : null,
    step: Number.isFinite(rawStep) ? rawStep : null,
    unit: input.getAttribute('aria-label') || ''
  };
}

// Keep this probe short. Speed matters more than perfect slider metadata.
async function probeSliderConfigFast() {
  const immediate = readSliderConfigFromDOM();
  if (immediate) return immediate;

  await new Promise(resolve => setTimeout(resolve, 40));
  const retry1 = readSliderConfigFromDOM();
  if (retry1) return retry1;

  await new Promise(resolve => setTimeout(resolve, 60));
  return readSliderConfigFromDOM();
}

// Jumble tiles can lag behind the question event, especially on slower devices.
function pollForJumbleTiles(attempt = 0) {
  return new Promise(resolve => {
    const tryExtract = () => {
      const tiles = [];
      let i = 0;
      while (true) {
        const el = document.querySelector(`[data-functional-selector="question-choice-text-${i}"]`);
        if (!el) break;
        tiles.push(el.textContent?.trim() || '');
        i++;
      }
      if (tiles.length === 0) {
        const cards = document.querySelectorAll('[data-functional-selector^="draggable-jumble-card-"]');
        for (const card of cards) tiles.push(card.getAttribute('aria-label') || card.textContent?.trim() || '');
      }
      if (tiles.length > 0 && tiles.some(t => t.length > 0)) resolve(tiles);
      else if (attempt < 15) setTimeout(() => pollForJumbleTiles(attempt + 1).then(resolve), 150);
      else resolve(tiles);
    };
    tryExtract();
  });
}

function pollForJumbleTextEls(attempt = 0) {
  return new Promise(resolve => {
    const tryExtract = () => {
      const els = [];
      let i = 0;
      while (true) {
        const el = document.querySelector(`[data-functional-selector="question-choice-text-${i}"]`);
        if (!el) break;
        els.push(el);
        i++;
      }
      if (els.length > 0) {
        log(`Found ${els.length} jumble text elements after ${attempt} polls`);
        resolve(els);
      } else if (attempt < 20) {
        setTimeout(() => pollForJumbleTextEls(attempt + 1).then(resolve), 150);
      } else {
        resolve(els);
      }
    };
    tryExtract();
  });
}

// This is the main answer path for quiz and multi-select questions.
async function highlightAnswers(answers, isMultiSelect, options) {
  const myNonce = submitNonce;
  const remaining = (loadingEndsAt > 0) ? Math.max(loadingEndsAt - Date.now(), 0) : 0;
  const maxWait = Math.max(remaining + 8000, 12000);
  const start = Date.now();
  const interval = 150;

  if (remaining > 0) {
    log(`Loading bar: ${remaining}ms remaining, polling until buttons appear`);
  }

  while (Date.now() - start < maxWait) {
    if (submitNonce !== myNonce) return;
    const elements = domAdapter.findAnswerElements();
    if (elements.length > 0) {
      applyHighlights(elements, answers, isMultiSelect, options);
      return;
    }
    await new Promise(r => setTimeout(r, interval));
  }
  updateStatus('No answer buttons found');
}

// Match the model output against the live buttons, then decide whether auto-click is safe.
function applyHighlights(elements, answers, isMultiSelect, options) {
  const matchedElements = [];

  log('Button texts:', elements.map(el => domAdapter.cleanButtonText(el)));

  for (const answer of answers) {
    let bestEl = null, bestScore = 0, secondBestScore = 0, indexFallback = null;

    const imageMatch = answer.match(/^Image\s*(\d+)$/i);
    if (imageMatch) {
      const idx = parseInt(imageMatch[1]) - 1;
      if (idx >= 0 && idx < elements.length && !matchedElements.some(m => m.el === elements[idx])) {
        matchedElements.push({ el: elements[idx], answer, score: 100, autoClickSafe: true });
        continue;
      }
    }

    const numMatch = answer.match(/^(?:Answer|Option|Choice)?\s*(\d+)$/i);
    if (numMatch) {
      const idx = parseInt(numMatch[1]) - 1;
      if (idx >= 0 && idx < elements.length) indexFallback = elements[idx];
    }

    // matchScore drops symbols, so "C", "C++" and "C#" (or "x > 0" / "x < 0") all
    // look alike to it. Prefer the button whose raw label equals the answer.
    const wanted = answer.toLowerCase().replace(/\s+/g, ' ').trim();
    const exactEl = wanted && elements.find(el => !matchedElements.some(m => m.el === el) && domAdapter.cleanButtonText(el) === wanted);
    if (exactEl) {
      matchedElements.push({ el: exactEl, answer, score: 100, autoClickSafe: true });
      continue;
    }

    for (const el of elements) {
      if (matchedElements.some(m => m.el === el)) continue;
      const text = domAdapter.cleanButtonText(el);
      const score = matching.matchScore(text, answer);
      if (score === 100) { bestEl = el; bestScore = 100; secondBestScore = 0; break; }
      if (score > bestScore) { secondBestScore = bestScore; bestScore = score; bestEl = el; }
      else if (score > secondBestScore) { secondBestScore = score; }
    }

    if (bestEl && bestScore >= 55) {
      const autoClickSafe = bestScore >= 85 && (bestScore - secondBestScore >= 8 || bestScore === 100);
      log(`Matched "${answer}" → "${domAdapter.cleanButtonText(bestEl)}" (score=${bestScore}, second=${secondBestScore}, autoClickSafe=${autoClickSafe})`);
      matchedElements.push({ el: bestEl, answer, score: bestScore, autoClickSafe });
    } else if (indexFallback && !matchedElements.some(m => m.el === indexFallback)) {
      log(`Index fallback for "${answer}"`);
      matchedElements.push({ el: indexFallback, answer, score: 50, autoClickSafe: false });
    } else {
      warn(`No match for "${answer}" (best score: ${bestScore})`);
    }
  }

  if (matchedElements.length === 0) { updateStatus('Could not match answers'); return; }

  if (options.highlight !== false && !options.silentMode) {
    for (const { el } of matchedElements) {
      el.style.border = '3px solid #00c853';
      el.style.boxShadow = '0 0 16px 4px rgba(0,200,83,.7)';
      el.style.borderRadius = '10px';
      el.style.transition = 'all .3s ease';
      el.animate([
        { transform: 'scale(1)', boxShadow: '0 0 12px 3px rgba(0,200,83,.5)' },
        { transform: 'scale(1.04)', boxShadow: '0 0 20px 5px rgba(0,200,83,.8)' },
        { transform: 'scale(1)', boxShadow: '0 0 12px 3px rgba(0,200,83,.5)' }
      ], { duration: 800, iterations: 3 });

      const hasImage = el.querySelector('img[data-functional-selector="image-answer"]');
      if (hasImage) {
        if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
        const badge = document.createElement('div');
        badge.className = 'kaihoot-checkmark';
        badge.textContent = '✅';
        badge.style.cssText = `
          position:absolute; top:50%; left:50%; transform:translate(-50%,-50%);
          font-size:3rem; z-index:10000; pointer-events:none;
          filter:drop-shadow(0 2px 8px rgba(0,0,0,0.7));
          animation:kaihoot-fadein .3s ease-out;
        `;
        el.appendChild(badge);
      } else {
        const check = document.createElement('span');
        check.textContent = ' ✅';
        check.style.cssText = 'font-size:1.2em; margin-left:6px; vertical-align:middle;';
        check.className = 'kaihoot-checkmark';
        el.appendChild(check);
      }
    }
  }

  if (options.autoClick !== false) {
    const matchedIndices = matchedElements.map(m => elements.indexOf(m.el)).filter(i => i >= 0);
    if (matchedElements.some(m => !m.autoClickSafe)) {
      warn('Auto-clicking despite at least one ambiguous match');
    }
    if (isMultiSelect && matchedIndices.length > 0) {
      waitForClickable(matchedElements[0].el, () => fireMultiClick(matchedIndices, elements), options);
    } else if (matchedIndices.length > 0) {
      waitForClickable(matchedElements[0].el, () => fireClick(matchedIndices[0], matchedElements[0].el), options);
    }
  }
}

// Run an answer action after the configured delay, unless the question changed
// meanwhile (which would answer the NEXT question with this one's choice).
function afterDelay(options, action, nonce = submitNonce) {
  const run = () => { if (nonce === submitNonce) action(); };
  const delay = options.answerDelay ?? 0;
  if (delay <= 0) run();
  else if (!options.silentMode) showTimerOverlay(delay, run);
  else setTimeout(run, delay * 1000);
}

// Buttons can render before they are really clickable, so wait for the disabled state to clear.
function waitForClickable(element, callback, options, retries = 15, nonce = submitNonce) {
  if (!element || nonce !== submitNonce) return;
  if (!element.disabled && element.offsetParent !== null) {
    afterDelay(options, callback, nonce);
  } else if (retries > 0) {
    setTimeout(() => waitForClickable(element, callback, options, retries - 1, nonce), 500);
  } else {
    updateStatus('Button never became clickable');
  }
}

const shortAnswer = () => (currentAnswer?.length > 60 ? currentAnswer.slice(0, 57) + '...' : currentAnswer);

// True while the page still shows controls the player could operate - i.e. it has
// not registered a submission yet. The answer selectors also match plain text on
// the waiting screen, so require something actually interactive.
function answerControlsLive() {
  return domAdapter.findAnswerElements().some(el => el.closest('button, [role="button"], [draggable="true"]') && !el.disabled && el.offsetParent !== null)
    || !!document.querySelector('input[data-functional-selector="text-answer-input"]:not(:disabled), input[data-functional-selector="slider-scale"]:not(:disabled), [data-functional-selector="pin-input-svg"]');
}

// "Answered" needs evidence: a server ack, or the page leaving the answering state.
// Otherwise report what is missing. pageSeen=false means the controls were never
// found, so their absence proves nothing.
async function reportSubmission(detail = shortAnswer(), nonce = submitNonce, pageSeen = true) {
  if (nonce !== submitNonce) return;
  updateStatus('Submitting…', detail);
  // Up to 6s for the page (covers the Submit-button retries), 1.5s for the ack.
  for (let i = 0; i < 40 && (answerControlsLive() || (i < 10 && packet.sent && !packet.acked && !packet.rejected)); i++) {
    await new Promise(r => setTimeout(r, 150));
    if (nonce !== submitNonce) return;
  }
  const pageDone = pageSeen && !answerControlsLive();
  let msg;
  if (packet.acked) msg = pageDone ? 'Answered ✅' : 'Answered ✅ (page not updated)';
  else if (pageDone) msg = 'Answered ✅ (page)';
  else if (packet.rejected) msg = 'Rejected ❌';
  else msg = packet.sent ? 'Sent, unconfirmed ⚠️' : 'Not submitted ❌';
  log(`Submission: ${msg} | packet=${JSON.stringify(packet)} pageDone=${pageDone}`);
  updateStatus(msg, detail);
}

// The packet is the submission of record; the click mirrors it so the Kahoot page
// also moves to its answered state.
function fireClick(index, el) {
  kaiSend('autoClickAnswer', index);
  try { el.click(); } catch (_) {}
  reportSubmission();
}

async function fireMultiClick(indices, allElements) {
  const nonce = submitNonce;
  const wanted = new Set(indices.filter(idx => Number.isInteger(idx) && idx >= 0 && idx < allElements.length));
  kaiSend('autoClickMultiSelect', [...wanted]);

  // Mirror it: toggle one option at a time and let the page show each before the
  // next, so back-to-back clicks cannot outrun the page's own state.
  const isOn = el => el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-checked') === 'true';
  for (const [idx, btn] of allElements.entries()) {
    if (btn.disabled || isOn(btn) === wanted.has(idx)) continue;
    try { btn.click(); } catch (_) {}
    for (let i = 0; i < 10 && isOn(btn) !== wanted.has(idx); i++) await new Promise(r => setTimeout(r, 50));
    if (nonce !== submitNonce) return;
  }

  // Submit only when the page shows exactly the set that was sent. Pages that expose
  // no selected state can't be checked, so they get the old blind submit.
  const readable = allElements.some(el => el.hasAttribute('aria-pressed') || el.hasAttribute('aria-checked'));
  if (!readable || allElements.every((el, idx) => isOn(el) === wanted.has(idx))) clickSubmitButton('multi-select', 0, nonce);
  else warn('Page selection differs from the sent answer - not pressing Submit');
  reportSubmission(shortAnswer(), nonce);
}

// Submit button behavior changes between Kahoot layouts, so keep the fallback finder broad.
function clickSubmitButton(context = 'generic', attempt = 0, nonce = submitNonce) {
  if (nonce !== submitNonce) return;

  const { element: btn, selector } = domAdapter.findSubmitButton();
  if (btn && !btn.disabled) {
    log(`Clicking ${context} submit via: ${selector}`);
    btn.click();
    return;
  }

  for (const btn of document.querySelectorAll('button')) {
    const text = btn.textContent.trim().toLowerCase();
    if (['submit', 'confirm', 'done', 'check', '提交', '送出', '確認'].includes(text) && !btn.disabled && btn.offsetParent !== null) {
      log(`Clicking ${context} submit via text: "${text}"`);
      btn.click();
      return;
    }
  }

  if (attempt < 12) {
    setTimeout(() => clickSubmitButton(context, attempt + 1, nonce), 400);
  } else {
    log(`No ${context} submit button found after 12 attempts`);
  }
}

function removeTimerOverlay() {
  // Cancel the pending countdown too, or a previous question's delayed answer
  // can fire against the current question's buttons.
  if (activeTimerHandle) { clearTimeout(activeTimerHandle); activeTimerHandle = null; }
  document.getElementById('kaihoot-timer')?.remove();
}

// Optional countdown overlay for delayed answers.
function showTimerOverlay(duration, callback) {
  removeTimerOverlay();
  if (!document.getElementById('kaihoot-timer-css')) {
    const css = document.createElement('style');
    css.id = 'kaihoot-timer-css';
    css.textContent = `
      @keyframes kaihoot-slide-in  { from { transform:translateX(120%); opacity:0 } to { transform:translateX(0); opacity:1 } }
      @keyframes kaihoot-slide-out { from { transform:translateX(0); opacity:1 } to { transform:translateX(120%); opacity:0 } }
    `;
    document.head?.appendChild(css);
  }

  const overlay = document.createElement('div');
  overlay.id = 'kaihoot-timer';
  overlay.style.cssText = `
    position:fixed; top:76px; right:20px;
    background:linear-gradient(135deg,rgba(5,150,105,.92),rgba(52,211,153,.92));
    color:#fff; padding:14px 18px; border-radius:12px;
    z-index:10001; font:600 14px/1.3 system-ui,sans-serif;
    box-shadow:0 6px 20px rgba(0,0,0,.35); min-width:180px;
    animation:kaihoot-slide-in .25s ease-out;
    backdrop-filter:blur(8px);
    pointer-events:none;
  `;

  const label = document.createElement('div');
  label.textContent = `Answering in ${duration}s…`;
  label.style.cssText = 'margin-bottom:8px; font-size:13px;';

  const track = document.createElement('div');
  track.style.cssText = 'width:100%; height:6px; border-radius:3px; background:rgba(255,255,255,.2); overflow:hidden;';
  const fill = document.createElement('div');
  fill.style.cssText = `width:100%; height:100%; border-radius:3px; background:#fff; transition:width ${duration}s linear;`;
  track.appendChild(fill);

  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = 'Skip wait';
  cancelBtn.style.cssText = 'margin-top:8px; background:rgba(255,255,255,.2); border:none; color:#fff; padding:4px 12px; border-radius:4px; cursor:pointer; font-size:11px; font-weight:600; pointer-events:auto;';

  overlay.append(label, track, cancelBtn);
  (document.body || document.documentElement).appendChild(overlay);
  requestAnimationFrame(() => { fill.style.width = '0%'; });

  let fired = false;
  const fire = () => { if (fired) return; fired = true; activeTimerHandle = null; slideOutAndRemove(overlay, callback); };

  const timer = setTimeout(fire, duration * 1000);
  activeTimerHandle = timer;
  cancelBtn.addEventListener('click', () => { clearTimeout(timer); fire(); });
  fill.addEventListener('transitionend', () => { if (!fired) { clearTimeout(timer); fire(); } }, { once: true });
}

function slideOutAndRemove(el, afterRemove) {
  el.style.animation = 'kaihoot-slide-out .25s ease-in forwards';
  setTimeout(() => { el.remove(); afterRemove?.(); }, 260);
}

// Pin questions sometimes hide the image URL in different places. This helper keeps that lookup in one spot.
function extractPinImageUrl() {
  const svgEl = document.querySelector('[data-functional-selector="pin-input-svg"]');
  if (svgEl) {
    const imgEl = svgEl.querySelector('image[href], image[xlink\\:href]');
    if (imgEl) {
      const url = imgEl.getAttribute('href') || imgEl.getAttribute('xlink:href');
      if (url) { log('Pin image from SVG:', url.slice(0, 80)); return url; }
    }
  }
  const scaledImg = document.querySelector('[data-functional-selector="media-container__media-image"]');
  if (scaledImg) {
    const url = scaledImg.getAttribute('href') || scaledImg.getAttribute('src');
    if (url) { log('Pin image from media-container:', url.slice(0, 80)); return url; }
  }
  log('Pin image: no image found in DOM');
  return null;
}

// Extract the question's media image URL from the DOM (non-pin questions).
function extractQuestionImageUrl() {
  const img = document.querySelector('img[data-functional-selector="media-container__media-image"]');
  if (img) {
    const url = img.getAttribute('src');
    if (url) { log('Question image from DOM:', url.slice(0, 80)); return url; }
  }
  return null;
}

// For Pin, the content script only draws the suggestion and hands the actual placement to injected.js.
async function placePinOnSvg(coords, options = {}) {

  const deadline = (loadingEndsAt > 0 ? loadingEndsAt : Date.now()) + 5000;
  let svgEl = null;

  for (let attempt = 0; attempt < 80; attempt++) {
    svgEl = document.querySelector('[data-functional-selector="pin-input-svg"]');
    if (svgEl) {
      const rect = svgEl.getBoundingClientRect();
      const isVisible = rect.width > 50 && rect.height > 50;
      const noLoadingOverlay = !document.querySelector('[data-functional-selector="loading-bar-progress"]');
      if (isVisible && noLoadingOverlay) {

        await new Promise(r => setTimeout(r, 100));
        log(`Pin: SVG visible, overlay clear (attempt ${attempt}, ${Date.now()})`);
        break;
      }
    }
    svgEl = null;
    if (Date.now() > deadline) break;
    await new Promise(r => setTimeout(r, 100));
  }

  if (!svgEl) {
    svgEl = document.querySelector('[data-functional-selector="pin-input-svg"]');
    if (!svgEl) { updateStatus('Pin SVG not found'); return; }
    warn('Pin: proceeding despite overlay check');
  }

  log(`Pin: placing at ${coords.x.toFixed(1)}%, ${coords.y.toFixed(1)}%`);

  const doPlace = () => {
    kaiSend('autoPinAnswer', { x: coords.x, y: coords.y });
    reportSubmission();
  };

  if (options.autoClick !== false) {
    afterDelay(options, doPlace);
  } else {
    if (options.highlight !== false && !options.silentMode) showPinCrosshair(svgEl, coords);
    updateStatus('Pin here 📍', `${coords.x.toFixed(1)}%, ${coords.y.toFixed(1)}%`);
  }
}

// Draw a lightweight crosshair so suggest-only mode still feels useful.
function showPinCrosshair(svgEl, coords) {
  document.querySelectorAll('.kaihoot-pin-crosshair').forEach(el => el.remove());

  const imgEl = svgEl.querySelector('[data-functional-selector="media-container__media-image"]')
    || svgEl.querySelector('image[href], image[xlink\\:href]')
    || svgEl.querySelector('image');
  const viewBox = String(svgEl.getAttribute('viewBox') || '').trim();
  const vb = viewBox ? viewBox.split(/[\s,]+/).map(Number) : [0, 0, 0, 0];
  const hasViewBox = vb.length === 4 && vb.every(Number.isFinite);
  const imgX = parseFloat(imgEl?.getAttribute('x') || String((hasViewBox ? vb[0] : 0) || 0));
  const imgY = parseFloat(imgEl?.getAttribute('y') || String((hasViewBox ? vb[1] : 0) || 0));
  const imgWidth = parseFloat(imgEl?.getAttribute('width') || String((hasViewBox ? vb[2] : 0) || 0));
  const imgHeight = parseFloat(imgEl?.getAttribute('height') || String((hasViewBox ? vb[3] : 0) || 0));
  const vbX = hasViewBox ? vb[0] : imgX;
  const vbY = hasViewBox ? vb[1] : imgY;
  const vbWidth = (hasViewBox ? vb[2] : imgWidth) || 1;
  const vbHeight = (hasViewBox ? vb[3] : imgHeight) || 1;

  const svgTargetX = imgX + (coords.x / 100) * (imgWidth || vbWidth);
  const svgTargetY = imgY + (coords.y / 100) * (imgHeight || vbHeight);

  let screenX, screenY;
  const ctm = svgEl.getScreenCTM();
  if (ctm) {
    const pt = svgEl.createSVGPoint();
    pt.x = svgTargetX; pt.y = svgTargetY;
    const sp = pt.matrixTransform(ctm);
    screenX = sp.x; screenY = sp.y;
  } else {
    const rect = svgEl.getBoundingClientRect();
    screenX = rect.left + ((svgTargetX - vbX) / vbWidth) * rect.width;
    screenY = rect.top + ((svgTargetY - vbY) / vbHeight) * rect.height;
  }

  const crosshair = document.createElement('div');
  crosshair.className = 'kaihoot-pin-crosshair';
  crosshair.style.cssText = `position:fixed; left:${screenX}px; top:${screenY}px; transform:translate(-50%,-50%); z-index:9999; pointer-events:none; width:0; height:0;`;

  const ring = document.createElement('div');
  ring.style.cssText = 'position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); width:40px; height:40px; border:3px solid #ff3333; border-radius:50%; animation:kaihoot-pulse 1.2s ease-in-out infinite;';
  const dot = document.createElement('div');
  dot.style.cssText = 'position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); width:12px; height:12px; background:#ff3333; border-radius:50%; box-shadow:0 0 6px rgba(255,51,51,0.6);';
  const hLine = document.createElement('div');
  hLine.style.cssText = 'position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); width:60px; height:2px; background:rgba(255,51,51,0.7);';
  const vLine = document.createElement('div');
  vLine.style.cssText = 'position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); width:2px; height:60px; background:rgba(255,51,51,0.7);';
  const labelEl = document.createElement('div');
  labelEl.style.cssText = 'position:absolute; left:calc(50% + 16px); top:calc(50% + 16px); background:rgba(0,0,0,0.85); color:#fff; padding:3px 8px; border-radius:4px; font:600 11px/1.3 monospace; white-space:nowrap;';
  labelEl.textContent = `📍 ${coords.x.toFixed(0)}%, ${coords.y.toFixed(0)}%`;

  if (!document.getElementById('kaihoot-pulse-style')) {
    const style = document.createElement('style');
    style.id = 'kaihoot-pulse-style';
    style.textContent = '@keyframes kaihoot-pulse { 0%,100% { width:40px; height:40px; opacity:.9 } 50% { width:56px; height:56px; opacity:.4 } }';
    document.head.appendChild(style);
  }

  crosshair.append(ring, dot, hLine, vLine, labelEl);
  (document.body || document.documentElement).appendChild(crosshair);

  // Reposition on a throttled timer instead of every animation frame - the
  // crosshair only needs to track scroll/resize, not run at 60fps for a minute.
  const reposition = () => {
    const newCtm = svgEl.getScreenCTM();
    if (newCtm) {
      const pt2 = svgEl.createSVGPoint();
      pt2.x = svgTargetX; pt2.y = svgTargetY;
      const sp2 = pt2.matrixTransform(newCtm);
      crosshair.style.left = sp2.x + 'px';
      crosshair.style.top = sp2.y + 'px';
    }
  };
  let posTimer = setInterval(() => {
    if (!crosshair.isConnected) { clearInterval(posTimer); return; }
    reposition();
  }, 200);

  const observer = new MutationObserver(() => {
    if (!crosshair.isConnected || !svgEl.isConnected || !document.querySelector('[data-functional-selector="pin-input-svg"]')) {
      crosshair.remove(); clearInterval(posTimer); observer.disconnect();
    }
  });
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
  setTimeout(() => { if (crosshair.isConnected) { crosshair.remove(); clearInterval(posTimer); observer.disconnect(); } }, 60000);
}

// Jumble is handled in the page context when possible, with a DOM fallback here if needed.
async function solveJumbleFromDOM(answerWord, options) {
  const myNonce = submitNonce;

  if (loadingEndsAt > 0) {
    const remaining = loadingEndsAt - Date.now();
    if (remaining > 0) {
      log(`Jumble: waiting ${remaining}ms for loading to finish`);
      await new Promise(r => setTimeout(r, remaining));
    }
  }

  for (let i = 0; i < 30; i++) {
    if (document.querySelector('[class*="arranger__Container"], [data-functional-selector="question-choice-text-0"]')) break;
    await new Promise(r => setTimeout(r, 200));
  }

  if (myNonce !== submitNonce) return;

  // Honor the answer delay before submitting (the WS packet goes out via the event
  // below); mirrors the open-ended path. autoClick off = suggest-only, no delay.
  if (options.autoClick !== false && options.answerDelay > 0) {
    log(`Jumble: waiting ${options.answerDelay}s delay`);
    await new Promise(r => setTimeout(r, options.answerDelay * 1000));
    if (myNonce !== submitNonce) return;
  }

  let injectedHandled = false;
  const onHandled = () => { injectedHandled = true; };
  window.addEventListener('kaihootJumbleHandled', onHandled, { once: true });

  kaiSend('autoJumbleAnswer', { answerWord, autoClick: options.autoClick !== false });

  await new Promise(r => setTimeout(r, 1500));
  window.removeEventListener('kaihootJumbleHandled', onHandled);
  if (myNonce !== submitNonce) return;

  if (injectedHandled) {
    log('Jumble mirrored by injected.js (React state)');
    reportSubmission(answerWord, myNonce);
    return;
  }

  log('Injected.js did not reorder the page, trying DOM clicks');

  // If the packet already went out, a page-side failure must not hide that.
  const giveUp = (msg, pageSeen) => {
    if (myNonce !== submitNonce) return;
    if (packet.sent) reportSubmission(answerWord, myNonce, pageSeen);
    else updateStatus(msg);
  };

  const textEls = await pollForJumbleTextEls();
  if (myNonce !== submitNonce) return;
  if (textEls.length === 0) { giveUp('Jumble tiles not found', false); return; }

  const labels = textEls.map(el => el.textContent?.trim() || '');
  log('Jumble tile labels:', labels);

  const order = matching.computeTileOrder(answerWord, labels);
  if (!order) { giveUp(`Can't map answer to tiles`, true); return; }
  log(`Tile order: [${order}] → "${order.map(i => labels[i]).join('')}"`);

  if (options.highlight !== false && !options.silentMode) showJumbleBadges(textEls, order);

  if (options.autoClick === false) {
    updateStatus('Jumble order shown', answerWord);
    return;
  }

  // Delay (if any) was already applied before the WS submit above; click now.
  clickJumbleTilesSequence(textEls, order, () => {
    setTimeout(() => { clickSubmitButton('jumble', 0, myNonce); reportSubmission(answerWord, myNonce); }, 500);
  }, 0, myNonce);
}

// Open-ended answers need to wait for the input to exist, but not for the whole intro animation.
async function dispatchOpenEndedAnswer(answer, options = {}) {
  const myNonce = submitNonce;
  const { autoClick = true, answerDelay = 0 } = options;

  const deadline = (loadingEndsAt > 0 ? loadingEndsAt : Date.now()) + 5000;
  let inputReady = false;

  for (let attempt = 0; attempt < 80; attempt++) {
    const input = document.querySelector('input[data-functional-selector="text-answer-input"]');
    if (input && !input.disabled) {
      const noOverlay = !document.querySelector('[data-functional-selector="loading-bar-progress"]');
      if (noOverlay) {
        log(`Open-ended: input found, overlay clear (attempt ${attempt})`);
        inputReady = true;
        break;
      }
    }
    if (Date.now() > deadline) break;
    if (submitNonce !== myNonce) return;
    await new Promise(r => setTimeout(r, 100));
  }

  if (!inputReady) {

    const input = document.querySelector('input[data-functional-selector="text-answer-input"]');
    if (!input) { updateStatus('✏️ Input not found'); return; }
    warn('Open-ended: proceeding despite overlay check');
  }

  if (submitNonce !== myNonce) return;

  if (answerDelay > 0) {
    log(`Open-ended: waiting ${answerDelay}s delay`);
    await new Promise(r => setTimeout(r, answerDelay * 1000));
    if (submitNonce !== myNonce) return;
  }

  kaiSend('autoTypeAnswer', { answer, autoClick });
  log(`Open-ended: dispatched "${answer}" to injected.js`);
  if (autoClick) reportSubmission(`✏️ ${answer}`, myNonce);
  else updateStatus('Answer typed', `✏️ ${answer}`);
}

// Slider answers are sent early, then mirrored into the UI once the control is ready.
async function solveSliderFromDOM(value, options) {
  const myNonce = submitNonce;

  const earlyInput = document.querySelector('input[data-functional-selector="slider-scale"]');
  // Skip the early (no-delay) WS send when an answer delay is set, so the delayed
  // autoSliderAnswer below is the one that submits - otherwise the delay does nothing.
  if (earlyInput && options.autoClick !== false && !(options.answerDelay > 0)) {
    const rawMin = parseFloat(earlyInput.min), rawMax = parseFloat(earlyInput.max), rawStep = parseFloat(earlyInput.step);
    const min = isNaN(rawMin) ? 0 : rawMin, max = isNaN(rawMax) ? 100 : rawMax, step = isNaN(rawStep) ? 1 : rawStep;
    const snapped = Math.max(min, Math.min(max, min + Math.round((value - min) / step) * step));
    kaiSend('sliderWSSend', { value: snapped });
    log(`Slider: early WS sent with snapped value ${snapped}`);
  }

  const deadline = (loadingEndsAt > 0 ? loadingEndsAt : Date.now()) + 5000;
  let rangeInput = null;

  for (let attempt = 0; attempt < 80; attempt++) {
    rangeInput = document.querySelector('input[data-functional-selector="slider-scale"]');
    if (rangeInput) {
      const noLoadingOverlay = !document.querySelector('[data-functional-selector="loading-bar-progress"]');
      if (noLoadingOverlay) {
        await new Promise(r => setTimeout(r, 100));
        log(`Slider: range input found, overlay clear (attempt ${attempt})`);
        break;
      }
    }
    rangeInput = null;
    if (Date.now() > deadline) break;
    if (submitNonce !== myNonce) return;
    await new Promise(r => setTimeout(r, 100));
  }

  if (!rangeInput) {

    rangeInput = document.querySelector('input[data-functional-selector="slider-scale"]');
    if (!rangeInput) { updateStatus('🎚️ Slider not found'); return; }
    warn('Slider: proceeding despite overlay check');
  }

  const rawMin = parseFloat(rangeInput.min);
  const rawMax = parseFloat(rangeInput.max);
  const rawStep = parseFloat(rangeInput.step);
  const min = isNaN(rawMin) ? 0 : rawMin;
  const max = isNaN(rawMax) ? 100 : rawMax;
  const step = isNaN(rawStep) ? 1 : rawStep;
  const unit = rangeInput.getAttribute('aria-label') || '';
  log(`Slider: value=${value}, range=${min}-${max}, step=${step}, unit="${unit}"`);

  if (options.highlight !== false && !options.silentMode) {
    highlightSliderMarker(value);
  }

  if (options.autoClick === false) {
    updateStatus('Slider answer shown', `🎚️ ${value} ${unit}`);
    return;
  }

  // If the answer beat the early packet to the page (or the socket was not ready),
  // let injected.js send the packet now instead of never.
  afterDelay(options, () => {
    kaiSend('autoSliderAnswer', { value, autoClick: true, skipWS: packet.sent });
    reportSubmission(`🎚️ ${value} ${unit}`, myNonce);
  }, myNonce);
}

// Mark the closest visible slider tick so suggest-only mode has something concrete to show.
function highlightSliderMarker(targetValue) {

  const markers = document.querySelectorAll('[class*="MarkerContainer"], [data-functional-selector*="marker-container"]');
  let bestMarker = null, bestDiff = Infinity;

  for (const m of markers) {
    const label = m.querySelector('[class*="NumberIndicator"]');
    if (!label) continue;
    const numText = label.textContent.replace(/\s/g, '').replace(/\u00a0/g, '');
    const num = parseFloat(numText);
    if (isNaN(num)) continue;
    const diff = Math.abs(num - targetValue);
    if (diff < bestDiff) { bestDiff = diff; bestMarker = m; }
  }

  if (bestMarker) {
    const dot = bestMarker.querySelector('[class*="Marker-sc"], [data-functional-selector*="marker"]');
    if (dot) {
      dot.style.border = '3px solid #00ff00';
      dot.style.boxShadow = '0 0 12px #00ff00';
      dot.style.borderRadius = '50%';
      dot.style.transition = 'all 0.3s ease';
      dot.classList.add('kaihoot-slider-marked');
    }
  }
}

// Click the jumble tiles in sequence when we have to fall back to DOM interaction.
function clickJumbleTilesSequence(textEls, order, onComplete, idx = 0, nonce = submitNonce) {
  if (nonce !== submitNonce) return; // the question changed: these tiles aren't ours any more
  if (idx >= order.length) {
    log('All jumble tiles clicked');
    if (onComplete) onComplete();
    return;
  }

  const originalLabels = textEls.map(el => el.textContent?.trim() || '');
  const targetLabel = originalLabels[order[idx]];

  let currentTextEl = null;
  for (let i = 0; ; i++) {
    const el = document.querySelector(`[data-functional-selector="question-choice-text-${i}"]`);
    if (!el) break;
    if (el.textContent?.trim() === targetLabel) { currentTextEl = el; break; }
  }

  if (!currentTextEl) {
    currentTextEl = textEls[order[idx]];
    if (!currentTextEl?.isConnected) {
      warn(`Tile "${targetLabel}" gone, skipping`);
      clickJumbleTilesSequence(textEls, order, onComplete, idx + 1, nonce);
      return;
    }
  }

  const rect = currentTextEl.getBoundingClientRect();
  const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;

  const interactive = currentTextEl.closest('[draggable="true"]')
    || currentTextEl.closest('button')
    || currentTextEl.closest('[role="button"]')
    || currentTextEl.closest('[data-functional-selector*="card"]');
  const targets = [...new Set([interactive, currentTextEl].filter(Boolean))];

  const evtBase = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };

  for (const t of targets) {
    t.dispatchEvent(new PointerEvent('pointerdown', { ...evtBase, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    t.dispatchEvent(new MouseEvent('mousedown', evtBase));
  }

  setTimeout(() => {
    if (nonce !== submitNonce) return;
    for (const t of targets) {
      t.dispatchEvent(new PointerEvent('pointerup', { ...evtBase, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      t.dispatchEvent(new MouseEvent('mouseup', evtBase));
      t.dispatchEvent(new MouseEvent('click', evtBase));
      t.click();
    }
    setTimeout(() => clickJumbleTilesSequence(textEls, order, onComplete, idx + 1, nonce), 500);
  }, 80);
}

// Number badges make the intended tile order obvious in highlight mode.
function showJumbleBadges(textEls, order) {
  document.querySelectorAll('.kaihoot-jumble-badge').forEach(el => el.remove());

  for (let pos = 0; pos < order.length; pos++) {
    const textEl = textEls[order[pos]];
    if (!textEl) continue;

    const container = textEl.closest('[draggable="true"]')
      || textEl.closest('[data-functional-selector*="card"]')
      || textEl.closest('[data-functional-selector*="choice"]')
      || textEl.parentElement?.parentElement
      || textEl.parentElement;
    if (!container) continue;

    if (getComputedStyle(container).position === 'static') {
      container.style.position = 'relative';
    }

    const badge = document.createElement('div');
    badge.className = 'kaihoot-jumble-badge';
    badge.textContent = String(pos + 1);
    badge.style.cssText = `
      position:absolute; top:-8px; right:-8px;
      width:24px; height:24px; background:#ff3333; color:#fff; border-radius:50%;
      display:flex; align-items:center; justify-content:center;
      font:bold 14px sans-serif; z-index:10000;
      box-shadow:0 2px 8px rgba(0,0,0,0.5); pointer-events:none;
      animation:kaihoot-fadein .3s ease ${pos * 0.1}s both;
    `;
    container.appendChild(badge);
  }

  const cleanup = () => { document.querySelectorAll('.kaihoot-jumble-badge').forEach(el => el.remove()); observer.disconnect(); };
  setTimeout(cleanup, 15000);
  const observer = new MutationObserver(() => {
    if (!document.querySelector('[data-functional-selector="question-choice-text-0"]')) { cleanup(); }
  });
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
}

// One style block keeps the overlays self-contained and easy to remove later.
function injectGlobalStyles() {
  if (document.getElementById('kaihoot-global-css')) return;
  const s = document.createElement('style');
  s.id = 'kaihoot-global-css';
  s.textContent = '@keyframes kaihoot-fadein { from { opacity:0; transform:translateY(-8px) } to { opacity:1; transform:translateY(0) } }';
  if (document.head) document.head.appendChild(s);
  else document.addEventListener('DOMContentLoaded', () => document.head?.appendChild(s));
}
injectGlobalStyles();

}


/* ===== kAIhoot logo (from the extension's icon) ===== */
const KA_LOGO = "data:image/png;base64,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";

/* ===== settings panel ===== */
/* ================================================================
 * kAIhoot Mobile - in-page control panel (mobile-first, compact)
 * Floating button opens a bottom sheet: live Q/A, a big "Answer now",
 * the everyday toggles, and setup (pin options, API key + models) in
 * collapsibles. Sized so the closed view fills the screen with no scroll.
 * Top frame only. Talks to the content world via KA.*.
 * ================================================================ */
(function initPanel() {
  if (window.top !== window.self) return;            // top frame only
  if (window.__kAIhootPanelLoaded) return;
  window.__kAIhootPanelLoaded = true;

  const MODELS = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-astra'];
  const VISION = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-astra'];
  const d = KA.defaults;
  const LOGO = (typeof KA_LOGO !== 'undefined') ? KA_LOGO : '';   // data URI, injected by the build

  const css = `
  .ka-root, .ka-root *{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
  #ka-fab{position:fixed;right:16px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:2147483646;
    width:58px;height:58px;border-radius:50%;background:#0f3d2e center/cover no-repeat;border:2px solid rgba(255,255,255,.14);
    box-shadow:0 8px 22px rgba(0,0,0,.45);cursor:pointer;padding:0;transition:transform .15s;touch-action:manipulation;}
  #ka-fab:active{transform:scale(.92);}
  #ka-fab .dot{position:absolute;top:-5px;right:3px;width:13px;height:13px;border-radius:50%;background:#6b7280;border:2px solid #0d1117;}
  #ka-fab.ready .dot{background:#34d399;}
  #ka-fab.busy .dot{background:#fbbf24;animation:ka-pulse 1s infinite;}
  @keyframes ka-pulse{0%,100%{opacity:1}50%{opacity:.35}}

  #ka-backdrop{position:fixed;inset:0;z-index:2147483645;background:rgba(0,0,0,.55);opacity:0;pointer-events:none;
    transition:opacity .25s;backdrop-filter:blur(2px);}
  #ka-backdrop.open{opacity:1;pointer-events:auto;}

  #ka-sheet{position:fixed;left:0;right:0;bottom:0;z-index:2147483647;max-height:80vh;max-height:80dvh;display:flex;flex-direction:column;
    background:#111317;color:#e9edf2;border-top-left-radius:20px;border-top-right-radius:20px;overscroll-behavior:contain;
    box-shadow:0 -12px 40px rgba(0,0,0,.6);font-family:"Segoe UI",system-ui,-apple-system,sans-serif;
    transform:translateY(110%);transition:transform .28s cubic-bezier(.22,1,.36,1);padding-bottom:env(safe-area-inset-bottom);}
  #ka-sheet.open{transform:translateY(0);}
  #ka-sheet.dragging{transition:none;}

  .ka-grab{flex:0 0 auto;padding:7px 0 2px;display:flex;justify-content:center;cursor:grab;touch-action:none;}
  .ka-grab::before{content:'';width:38px;height:4px;border-radius:999px;background:#3a3f47;}
  .ka-top{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;padding:2px 15px 7px;}
  .ka-brand{display:flex;align-items:center;gap:8px;}
  .ka-mark{width:26px;height:26px;border-radius:7px;object-fit:cover;flex:0 0 auto;}
  .ka-logo{font-size:19px;font-weight:800;background:linear-gradient(135deg,#34d399,#6ee7b7);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;}
  .ka-ver{font-size:11px;color:#8b93a0;font-weight:500;}
  .ka-right{display:flex;align-items:center;gap:8px;}
  .ka-pill{font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.04);color:#9aa2af;white-space:nowrap;}
  .ka-pill.ok{background:rgba(16,185,129,.15);border-color:rgba(16,185,129,.35);color:#6ee7b7;}
  .ka-pill.busy{background:rgba(251,191,36,.14);border-color:rgba(251,191,36,.35);color:#fcd34d;}
  .ka-pill.bad{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.35);color:#fca5a5;}
  .ka-x{background:none;border:none;color:#9aa2af;font-size:26px;line-height:1;padding:0 2px;cursor:pointer;}

  .ka-body{flex:1 1 auto;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:0 14px 12px;}

  .ka-live{background:linear-gradient(180deg,rgba(16,185,129,.09),rgba(16,185,129,.03));border:1px solid rgba(16,185,129,.18);
    border-radius:14px;padding:11px 13px;margin-bottom:11px;}
  .ka-live .lab{font-size:10px;font-weight:800;letter-spacing:1px;color:#6ee7b7;opacity:.85;}
  .ka-live .q{font-size:14px;line-height:1.3;color:#dfe5ec;margin:3px 0 7px;word-break:break-word;}
  .ka-live .a{font-size:19px;line-height:1.2;font-weight:800;color:#34d399;word-break:break-word;}
  .ka-live.idle .a{color:#6b7280;font-weight:600;font-size:14px;}

  .ka-now{width:100%;padding:13px;border-radius:12px;border:none;cursor:pointer;font-size:16px;font-weight:800;color:#fff;
    background:linear-gradient(135deg,#059669,#34d399);box-shadow:0 5px 14px rgba(16,185,129,.3);touch-action:manipulation;}
  .ka-now:active{transform:scale(.98);}

  .ka-sec{font-size:11.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:#aab2bf;margin:13px 2px 2px;}
  .ka-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 2px;border-top:1px solid rgba(255,255,255,.07);font-size:15px;font-weight:600;min-height:46px;}
  .ka-row:first-of-type{border-top:none;}
  .ka-row .sub{display:block;font-size:12px;font-weight:400;color:#8b93a0;margin-top:1px;}

  .ka-sw{position:relative;width:48px;height:28px;flex:0 0 auto;}
  .ka-sw input{opacity:0;width:0;height:0;position:absolute;}
  .ka-trk{position:absolute;inset:0;border-radius:999px;background:#2b2f36;transition:background .2s;}
  .ka-trk::after{content:'';position:absolute;left:3px;top:3px;width:22px;height:22px;border-radius:50%;background:#868d99;transition:transform .2s,background .2s;}
  .ka-sw input:checked + .ka-trk{background:rgba(16,185,129,.32);}
  .ka-sw input:checked + .ka-trk::after{transform:translateX(20px);background:#10b981;}

  .ka-delay{padding:10px 2px;border-top:1px solid rgba(255,255,255,.07);}
  .ka-delay .hd{display:flex;align-items:center;justify-content:space-between;font-size:15px;font-weight:600;margin-bottom:7px;}
  .ka-delay .val{font-weight:800;color:#34d399;}
  .ka-delay input[type=range]{width:100%;accent-color:#10b981;height:26px;}

  .ka-acc{border-top:1px solid rgba(255,255,255,.07);}
  .ka-acc > .hdr{display:flex;align-items:center;justify-content:space-between;padding:12px 2px;font-size:14.5px;font-weight:700;color:#cdd3db;cursor:pointer;}
  .ka-acc > .hdr .chev{color:#8b93a0;transition:transform .2s;font-size:12px;}
  .ka-acc.open > .hdr .chev{transform:rotate(90deg);}
  .ka-acc > .inner{display:none;padding:0 2px 8px;}
  .ka-acc.open > .inner{display:block;}

  .ka-lbl{display:block;font-size:11.5px;letter-spacing:.4px;text-transform:uppercase;color:#9aa2af;margin:10px 0 5px;}
  .ka-inp,.ka-sel{width:100%;padding:12px 12px;border-radius:11px;border:1px solid #2b2f36;background:#191c21;color:#e9edf2;font-size:15px;}
  .ka-inp:focus,.ka-sel:focus{outline:none;border-color:#10b981;box-shadow:0 0 0 2px rgba(16,185,129,.18);}
  .ka-two{display:flex;gap:10px;}.ka-two > div{flex:1;min-width:0;}
  .ka-btns{display:flex;gap:10px;margin-top:12px;}
  .ka-btn{flex:1;padding:12px;border-radius:11px;font-size:15px;font-weight:700;border:none;cursor:pointer;touch-action:manipulation;}
  .ka-save{background:#10b981;color:#fff;}.ka-save:active{background:#059669;}
  .ka-clear{background:transparent;color:#c2c8d0;border:1px solid #333942;}
  .ka-note{font-size:12px;color:#8b93a0;line-height:1.45;margin-top:10px;}
  .ka-update{display:block;margin:0 0 11px;padding:10px 12px;border-radius:12px;background:rgba(16,185,129,.14);border:1px solid rgba(16,185,129,.4);color:#6ee7b7;font-size:13px;font-weight:700;text-decoration:none;}
  .ka-updrow{display:flex;align-items:center;gap:10px;padding:12px 2px 2px;flex-wrap:wrap;}
  .ka-updbtn{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);color:#cdd3db;font-size:13px;font-weight:600;cursor:pointer;padding:8px 14px;border-radius:999px;touch-action:manipulation;}
  .ka-updbtn:active{background:rgba(255,255,255,.12);}
  .ka-updstatus{font-size:13px;font-weight:700;}
  .ka-updstatus.ok{color:#34d399;}
  .ka-updstatus.stale{color:#f87171;}
  .ka-updstatus.checking{color:#8b93a0;font-weight:500;}
  `;
  const style = document.createElement('style');
  style.textContent = css;

  const el = (tag, cls) => { const n = document.createElement(tag); if (cls) n.className = cls; return n; };
  const row = (id, label, sub) =>
    `<div class="ka-row"><span>${label}${sub ? `<span class="sub">${sub}</span>` : ''}</span>
      <label class="ka-sw"><input type="checkbox" id="${id}" aria-label="${label}"><span class="ka-trk"></span></label></div>`;
  const opts = (arr, sel) => arr.map(m => `<option value="${m}"${m === sel ? ' selected' : ''}>${m}</option>`).join('');

  const fab = el('button', 'ka-root'); fab.id = 'ka-fab';
  fab.innerHTML = '<span class="dot"></span>';
  if (LOGO) fab.style.backgroundImage = 'url("' + LOGO + '")';
  fab.setAttribute('aria-label', 'Open kAIhoot');

  const backdrop = el('div', 'ka-root'); backdrop.id = 'ka-backdrop';

  const sheet = el('div', 'ka-root'); sheet.id = 'ka-sheet';
  sheet.innerHTML = `
    <div class="ka-grab" id="ka-grab"></div>
    <div class="ka-top">
      <div class="ka-brand"><img class="ka-mark" id="ka-mark" alt=""><span class="ka-logo">kAIhoot</span><span class="ka-ver">${KA.version}</span></div>
      <div class="ka-right"><span class="ka-pill" id="ka-status">No key</span><button class="ka-x" id="ka-x" aria-label="Close">&times;</button></div>
    </div>
    <div class="ka-body">
      <a class="ka-update" id="ka-update" href="#" target="_blank" rel="noopener" style="display:none"></a>
      <div class="ka-live idle" id="ka-live">
        <div class="lab">LIVE</div>
        <div class="q" id="ka-q">Join a game - answers show up here.</div>
        <div class="a" id="ka-a">Waiting</div>
      </div>
      <button class="ka-now" id="ka-now">Answer now</button>

      <div class="ka-sec">Controls</div>
      ${row('ka-highlight', 'Highlight answers')}
      ${row('ka-autoclick', 'Auto-answer')}
      ${row('ka-silent', 'Silent mode')}
      <div class="ka-delay">
        <div class="hd"><span>Answer delay</span><span class="val" id="ka-delayval">Off</span></div>
        <input type="range" id="ka-delay" min="0" max="30" step="0.5" value="0" aria-label="Answer delay (seconds)">
      </div>

      <div class="ka-acc" id="ka-acc-pin">
        <div class="hdr" data-acc="ka-acc-pin"><span>Pin questions</span><span class="chev">&#9656;</span></div>
        <div class="inner">
          ${row('ka-pinhl', 'Show crosshair')}
          ${row('ka-pinauto', 'Auto-place pin', 'Approximate - suggest-only is safer')}
        </div>
      </div>

      <div class="ka-acc" id="ka-acc-api">
        <div class="hdr" data-acc="ka-acc-api"><span>API key &amp; models</span><span class="chev">&#9656;</span></div>
        <div class="inner">
          <label class="ka-lbl">OpenAI API key</label>
          <input class="ka-inp" type="password" id="ka-key" placeholder="sk-..." aria-label="OpenAI API key" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
          <div class="ka-two" style="margin-top:4px">
            <div><label class="ka-lbl">Model</label><select class="ka-sel" id="ka-model" aria-label="Model">${opts(MODELS, d.openaiModel)}</select></div>
            <div><label class="ka-lbl">Vision</label><select class="ka-sel" id="ka-vision" aria-label="Vision model">${opts(VISION, d.openaiVisionModel)}</select></div>
          </div>
          <div class="ka-btns">
            <button class="ka-btn ka-save" id="ka-save">Save</button>
            <button class="ka-btn ka-clear" id="ka-clear">Clear</button>
          </div>
          <div class="ka-note">Stored only on this device and sent only to OpenAI. kAIhoot is not affiliated with Kahoot!.</div>
        </div>
      </div>

      <div class="ka-updrow"><button class="ka-updbtn" id="ka-checkupd" type="button">Check for updates</button><span class="ka-updstatus" id="ka-updstatus"></span></div>
    </div>
  `;

  const docEl = document.documentElement;
  // Attach once <body> exists. At document-start (first cold load) the body isn't
  // parsed yet; appending the UI to the bare <html> can fail to render until a
  // refresh, so defer to DOMContentLoaded when the body isn't ready.
  const mount = () => {
    const root = document.body || docEl;
    root.appendChild(style); root.appendChild(backdrop); root.appendChild(sheet); root.appendChild(fab);
  };
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });

  const $ = (id) => sheet.querySelector('#' + id);
  const mark = $('ka-mark'); if (mark) { if (LOGO) mark.src = LOGO; else mark.style.display = 'none'; }
  const open = () => { sheet.style.transform = ''; sheet.classList.add('open'); backdrop.classList.add('open'); docEl.style.overflow = 'hidden'; };
  const close = () => { sheet.classList.remove('open'); backdrop.classList.remove('open'); docEl.style.overflow = ''; };
  fab.addEventListener('click', open);
  backdrop.addEventListener('click', close);
  $('ka-x').addEventListener('click', close);

  sheet.querySelectorAll('.hdr[data-acc]').forEach((h) => {
    h.addEventListener('click', () => document.getElementById(h.dataset.acc).classList.toggle('open'));
  });

  // Drag-to-close on the grabber
  (function drag() {
    let startY = 0, cur = 0, active = false;
    const onStart = (e) => { active = true; startY = (e.touches ? e.touches[0].clientY : e.clientY); sheet.classList.add('dragging'); };
    const onMove = (e) => {
      if (!active) return;
      cur = Math.max(0, (e.touches ? e.touches[0].clientY : e.clientY) - startY);
      sheet.style.transform = `translateY(${cur}px)`;
    };
    const onEnd = () => {
      if (!active) return; active = false; sheet.classList.remove('dragging');
      const shouldClose = cur > 110;
      // Always clear the inline drag offset. If closing, close() drops the
      // .open class so the sheet's closed transform (translateY 110%) animates
      // it the rest of the way out; otherwise it animates back up to open.
      sheet.style.transform = '';
      if (shouldClose) close();
      cur = 0;
    };
    // Drag down anywhere on the grabber or the header to dismiss.
    [$('ka-grab'), sheet.querySelector('.ka-top')].forEach((h) => {
      h.addEventListener('touchstart', onStart, { passive: true });
      h.addEventListener('touchmove', onMove, { passive: true });
      h.addEventListener('touchend', onEnd);
      h.addEventListener('touchcancel', onEnd);
      h.addEventListener('mousedown', onStart);
    });
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
  })();

  const setPill = (text, cls) => { const p = $('ka-status'); p.textContent = text; p.className = 'ka-pill' + (cls ? ' ' + cls : ''); };
  const setFab = (cls) => { fab.className = 'ka-root' + (cls ? ' ' + cls : ''); };
  const delayLabel = (v) => { $('ka-delayval').textContent = v > 0 ? v + 's' : 'Off'; };
  $('ka-delay').addEventListener('input', (e) => delayLabel(parseFloat(e.target.value)));

  let hasKey = false;
  (async function load() {
    const s = await KA.sync.get(['highlightOption', 'autoClickOption', 'pinHighlightOption', 'pinAutoClickOption', 'silentMode', 'answerDelay', 'openaiModel', 'openaiVisionModel']);
    const key = (await KA.local.get(['openaiApiKey'])).openaiApiKey || '';
    hasKey = !!key;
    $('ka-highlight').checked = s.highlightOption !== false;
    $('ka-autoclick').checked = s.autoClickOption !== false;
    $('ka-silent').checked = !!s.silentMode;
    $('ka-pinhl').checked = s.pinHighlightOption !== false;
    $('ka-pinauto').checked = !!s.pinAutoClickOption;
    const delay = s.answerDelay ?? 0; $('ka-delay').value = delay; delayLabel(delay);
    if (s.openaiModel && MODELS.includes(s.openaiModel)) $('ka-model').value = s.openaiModel;
    if (s.openaiVisionModel && VISION.includes(s.openaiVisionModel)) $('ka-vision').value = s.openaiVisionModel;
    $('ka-key').value = key;
    setPill(hasKey ? 'Ready' : 'No key', hasKey ? 'ok' : '');
    setFab(hasKey ? 'ready' : '');
    // First run with no key: pre-expand the API section so it's ready when the
    // user taps the button - but never auto-open the sheet over their game.
    if (!hasKey) document.getElementById('ka-acc-api').classList.add('open');
  })();

  const liveToggle = (id, storeKey) => $(id).addEventListener('change', (e) => KA.sync.set({ [storeKey]: e.target.checked }));
  liveToggle('ka-highlight', 'highlightOption');
  liveToggle('ka-autoclick', 'autoClickOption');
  liveToggle('ka-silent', 'silentMode');
  liveToggle('ka-pinhl', 'pinHighlightOption');
  liveToggle('ka-pinauto', 'pinAutoClickOption');

  let delayTimer = null;
  $('ka-delay').addEventListener('change', (e) => {
    clearTimeout(delayTimer); const v = parseFloat(e.target.value);
    delayTimer = setTimeout(() => KA.sync.set({ answerDelay: v }), 150);
  });

  $('ka-save').addEventListener('click', async () => {
    const key = $('ka-key').value.trim();
    await KA.local.set({ openaiApiKey: key });
    await KA.sync.set({ openaiModel: $('ka-model').value, openaiVisionModel: $('ka-vision').value });
    hasKey = !!key;
    setPill(hasKey ? 'Saved' : 'No key', hasKey ? 'ok' : 'bad');
    setFab(hasKey ? 'ready' : '');
    setTimeout(() => setPill(hasKey ? 'Ready' : 'No key', hasKey ? 'ok' : ''), 1300);
  });

  $('ka-clear').addEventListener('click', async () => {
    await KA.local.remove(['openaiApiKey']); $('ka-key').value = ''; hasKey = false;
    setPill('No key', ''); setFab('');
  });

  $('ka-now').addEventListener('click', () => { KA.manualAnswer(); });

  // --- update checker ---
  const REL_API = 'https://api.github.com/repos/Gavri-dev/kAIhoot/releases/latest';
  const REL_DL = 'https://github.com/Gavri-dev/kAIhoot/releases/latest/download/kAIhoot-mobile.user.js';
  // Tiny version compare (mirror of core isUpdateAvailable; the panel is outside the engine module).
  const verNewer = (cur, lat) => {
    if (!String(lat || '').trim()) return false;
    const p = v => String(v || '').trim().replace(/^v/i, '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
    const c = p(cur), l = p(lat);
    for (let i = 0; i < Math.max(c.length, l.length); i++) { const a = c[i] || 0, b = l[i] || 0; if (b !== a) return b > a; }
    return false;
  };
  async function checkUpdates(force) {
    const upd = $('ka-update'), st = $('ka-updstatus');
    try {
      let latest;
      const cached = await KA.local.get(['updLatest', 'updCheckedAt']);
      const fresh = cached.updCheckedAt && (Date.now() - cached.updCheckedAt < 6 * 3600 * 1000);
      if (!force && fresh) {
        latest = cached.updLatest;
      } else {
        if (force && st) { st.className = 'ka-updstatus checking'; st.textContent = 'Checking...'; }
        const r = await gmFetch(REL_API, { headers: { Accept: 'application/vnd.github+json' } });
        if (!r.ok) throw new Error('http');
        latest = ((await r.json()).tag_name || '').replace(/^v/i, '');
        await KA.local.set({ updLatest: latest, updCheckedAt: Date.now() });
      }
      const newer = verNewer(KA.version, latest);
      if (upd) {
        if (newer) { upd.textContent = 'Update available: v' + latest + ' - tap to download'; upd.href = REL_DL; upd.style.display = 'block'; }
        else upd.style.display = 'none';
      }
      if (force && st) { st.className = 'ka-updstatus ' + (newer ? 'stale' : 'ok'); st.textContent = newer ? ('Update available: v' + latest) : "You're up to date"; }
    } catch (e) { if (force && st) { st.className = 'ka-updstatus stale'; st.textContent = 'Check failed'; } }
  }
  $('ka-checkupd').addEventListener('click', () => checkUpdates(true));
  checkUpdates(false);

  KA.onUpdate((msg) => {
    if (!msg) return;
    const live = $('ka-live');
    if (msg.action === 'updateQuestion' && msg.question) {
      live.classList.remove('idle');
      $('ka-q').textContent = (msg.question.title || '').slice(0, 200) || '-';
      $('ka-a').textContent = 'Thinking…';
      setPill('Thinking…', 'busy'); setFab('busy');
    } else if (msg.action === 'updateAnswer') {
      live.classList.remove('idle');
      $('ka-a').textContent = msg.answer || '-';
      setPill('Answered', 'ok'); setFab('ready');
      setTimeout(() => setPill(hasKey ? 'Ready' : 'No key', hasKey ? 'ok' : ''), 2500);
    }
  });
})();


})();

