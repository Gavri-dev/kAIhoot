// Shared defaults and thresholds. Popup and service worker both import these.

export const DEFAULT_MODEL = 'gpt-6.2-sol';
export const DEFAULT_VISION_MODEL = 'gpt-6.2-sol';
export const DEPRECATED_MODELS = new Set([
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
export const MODEL_UPGRADES = {
  'gpt-6.1-sol': 'gpt-6.2-sol',
  'gpt-6-astra': 'gpt-6.2-astra'
};

// Normalize a stored model id: dead or empty -> fallback, superseded -> successor,
// otherwise keep the user's choice.
export function upgradeModelId(model, fallback = DEFAULT_MODEL) {
  const normalized = String(model || '').trim().toLowerCase();
  if (!normalized || DEPRECATED_MODELS.has(normalized)) return fallback;
  return MODEL_UPGRADES[normalized] || normalized;
}

// Turn raw stored settings into the effective request settings. Normalizing the
// ids here means a request never rides a dead/superseded model even if the
// service worker's startup migration has not finished writing storage yet.
export function resolveModelSettings(stored = {}) {
  return {
    model: upgradeModelId((stored.openaiModel || '').trim(), DEFAULT_MODEL),
    visionModel: upgradeModelId((stored.openaiVisionModel || '').trim(), DEFAULT_VISION_MODEL),
    fastMode: !!stored.fastMode
  };
}

// Compare version strings ("3.6.1", "v3.6.2", "3.6.1-mobile"): true when `latest`
// is newer than `current`. Used by the update checkers (popup + mobile panel).
export function isUpdateAvailable(current, latest) {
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
export function applyFastMode(body, fastMode) {
  if (fastMode && body && typeof body === 'object') body.service_tier = 'priority';
  return body;
}

export const MIN_TEXT_MATCH_SCORE = 0.85;

// A "classic" (non-reasoning) model takes temperature + max_tokens + a system
// role. Everything else - gpt-5*, gpt-6*, the o-series, and anything newer - is
// a reasoning model: developer role, max_completion_tokens, reasoning_effort,
// and NO temperature/top_p (the API 400s on sampling params when effort != none).
// We allow-list the known classic families so brand-new model ids default to
// modern reasoning behavior instead of silently breaking.
const CLASSIC_MODEL_PREFIX = /^(?:gpt-4|gpt-3|text-|davinci|babbage|curie|ada)/i;

export function isReasoningModel(model) {
  const name = String(model || '').trim();
  if (!name) return true;
  return !CLASSIC_MODEL_PREFIX.test(name);
}

// Reasoning-effort support differs across reasoning models: the GPT-5 family
// accepts 'minimal', but GPT-6 and newer start at 'low'. Clamp 'minimal' to the
// universally-supported 'low' for anything outside the GPT-5 family so requests
// don't 400 on an unsupported effort value.
export function normalizeReasoningEffort(model, effort) {
  const name = String(model || '').trim().toLowerCase();
  if (effort === 'minimal' && !/^gpt-5/.test(name)) return 'low';
  return effort;
}
