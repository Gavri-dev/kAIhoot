// kAIhoot popup

import { migrateApiKeyToLocal } from './core/storage.js';
import { DEFAULT_MODEL, DEFAULT_VISION_MODEL, isUpdateAvailable, upgradeModelId } from './core/constants.js';

const popupScroll     = document.querySelector('.popup-scroll');
const versionLabel    = document.getElementById('versionLabel');
const apiStatus       = document.getElementById('apiStatus');
const liveSection     = document.getElementById('liveSection');
const questionText    = document.getElementById('questionText');
const answerText      = document.getElementById('answerText');
const highlightCb     = document.getElementById('highlight');
const autoclickCb     = document.getElementById('autoclick');
const pinHighlightCb  = document.getElementById('pinHighlight');
const pinAutoclickCb  = document.getElementById('pinAutoclick');
const silentCb        = document.getElementById('silent');
const fastModeCb      = document.getElementById('fastMode');
const delaySlider     = document.getElementById('answerDelay');
const delayValue      = document.getElementById('delayValue');
const toggleOpenAI    = document.getElementById('toggleOpenAI');
const openaiSection   = document.getElementById('openaiSection');
const collapseArrow   = document.getElementById('collapseArrow');
const apiKeyInput     = document.getElementById('openaiApiKey');
const modelSelect     = document.getElementById('openaiModel');
const visionSelect    = document.getElementById('openaiVisionModel');
const saveBtn         = document.getElementById('saveApi');
const clearBtn        = document.getElementById('clearApi');
const updateBanner    = document.getElementById('updateBanner');
const updateText      = document.getElementById('updateText');
const checkUpdatesBtn = document.getElementById('checkUpdates');
const updateStatus    = document.getElementById('updateStatus');


const TYPE_LABELS = {
  quiz: 'MCQ', true_false: 'T/F', multiple_select_quiz: 'Multi',
  pin_it: 'Pin', jumble: 'Jumble', slider: 'Slider', open_ended: 'Open'
};

// --- Live tracking ---

function showQuestion(title, type) {
  if (!title) return;
  liveSection?.classList.remove('hidden');
  const badge = type && TYPE_LABELS[type] ? `[${TYPE_LABELS[type]}] ` : '';
  if (questionText) {
    questionText.textContent = badge + title;
    questionText.classList.add('active');
  }
}

function showAnswer(answer) {
  if (!answer) return;
  liveSection?.classList.remove('hidden');
  if (answerText) {
    answerText.textContent = answer;
    answerText.classList.remove('thinking');
    answerText.classList.add('active');
  }
}

function setThinking() {
  if (answerText) {
    answerText.textContent = 'Thinking...';
    answerText.classList.add('thinking');
    answerText.classList.remove('active');
  }
}

async function pollCurrentQuestion() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const resp = await chrome.tabs.sendMessage(tab.id, { action: 'getQuestion' });
    if (resp?.question) {
      showQuestion(resp.question.title, resp.question.type);
      if (resp.answer) showAnswer(resp.answer);
    }
  } catch (_) {}
}

chrome.runtime.onMessage.addListener((request) => {
  if (request.action === 'updateQuestion' && request.question) {
    showQuestion(request.question.title, request.question.type);
    setThinking();
  }
  if (request.action === 'updateAnswer' && request.answer) {
    showAnswer(request.answer);
  }
});

// --- Status ---

function setApiStatus(state) {
  if (!apiStatus) return;
  const map = {
    connected: ['Connected', 'ok'],
    invalid:   ['Invalid key', 'missing'],
    checking:  ['Checking…', ''],
    set:       ['Key set', ''],
    none:      ['No key', 'missing']
  };
  const [text, cls] = map[state] || map.none;
  apiStatus.textContent = text;
  apiStatus.className = `api-pill ${cls}`.trim();
}

// Lightweight check so the pill reflects whether the key actually works, rather
// than showing "Connected" for any non-empty string.
async function validateApiKey(key) {
  try {
    const resp = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${key}` } });
    if (resp.ok) return 'connected';
    if (resp.status === 401 || resp.status === 403) return 'invalid';
    return 'set'; // other error (e.g. rate limit) - key is plausibly fine, just unconfirmed
  } catch {
    return 'set'; // network error - can't verify; don't claim Connected or Invalid
  }
}

async function refreshApiStatus(key) {
  if (!key) { setApiStatus('none'); return; }
  setApiStatus('checking');
  setApiStatus(await validateApiKey(key));
}

function updateDelayLabel(value) {
  const text = value > 0 ? `${value}s` : 'Off';
  if (delayValue) delayValue.textContent = text;
  // Keep the screen-reader value in step; "0" alone would read meaninglessly.
  if (delaySlider) delaySlider.setAttribute('aria-valuetext', value > 0 ? `${value} seconds` : 'Off');
}

// Single source of truth for the API panel's open/closed state so the arrow
// glyph and aria-expanded never drift apart.
function setOpenAICollapsed(collapsed) {
  openaiSection?.classList.toggle('hidden', collapsed);
  if (collapseArrow) collapseArrow.textContent = collapsed ? '▸' : '▾';
  toggleOpenAI?.setAttribute('aria-expanded', String(!collapsed));
  // Only let the popup scroll while the drawer is open; closed, it sizes to fit.
  popupScroll?.classList.toggle('drawer-open', !collapsed);
}

// --- Settings ---

async function loadSettings() {
  const settings = await chrome.storage.sync.get([
    'highlightOption', 'autoClickOption', 'pinHighlightOption', 'pinAutoClickOption',
    'silentMode', 'fastMode', 'answerDelay', 'openaiModel', 'openaiVisionModel'
  ]);
  const migratedKey = await migrateApiKeyToLocal();

  if (highlightCb) highlightCb.checked = settings.highlightOption !== false;
  if (autoclickCb) autoclickCb.checked = settings.autoClickOption !== false;
  if (pinHighlightCb) pinHighlightCb.checked = settings.pinHighlightOption !== false;
  if (pinAutoclickCb) pinAutoclickCb.checked = !!settings.pinAutoClickOption;
  if (silentCb) silentCb.checked = !!settings.silentMode;
  if (fastModeCb) fastModeCb.checked = !!settings.fastMode;

  const delay = settings.answerDelay ?? 0;
  if (delaySlider) delaySlider.value = delay;
  updateDelayLabel(delay);

  if (apiKeyInput) apiKeyInput.value = migratedKey || '';

  // Set model dropdowns, auto-upgrading superseded/dead model ids.
  setSelectValue(modelSelect, upgradeModelId(settings.openaiModel, DEFAULT_MODEL), DEFAULT_MODEL);
  setSelectValue(visionSelect, upgradeModelId(settings.openaiVisionModel, DEFAULT_VISION_MODEL), DEFAULT_VISION_MODEL);

  refreshApiStatus(migratedKey);
  return !!migratedKey;
}

// Pick the matching option, or fall back to the default
function setSelectValue(select, value, fallback) {
  if (!select) return;
  const options = [...select.options].map(o => o.value);
  select.value = options.includes(value) ? value : fallback;
}

function wireSettings() {
  highlightCb?.addEventListener('change', () => chrome.storage.sync.set({ highlightOption: highlightCb.checked }));
  autoclickCb?.addEventListener('change', () => chrome.storage.sync.set({ autoClickOption: autoclickCb.checked }));
  pinHighlightCb?.addEventListener('change', () => chrome.storage.sync.set({ pinHighlightOption: pinHighlightCb.checked }));
  pinAutoclickCb?.addEventListener('change', () => chrome.storage.sync.set({ pinAutoClickOption: pinAutoclickCb.checked }));
  silentCb?.addEventListener('change', () => chrome.storage.sync.set({ silentMode: silentCb.checked }));
  fastModeCb?.addEventListener('change', () => chrome.storage.sync.set({ fastMode: fastModeCb.checked }));

  let delayDebounce = null;
  delaySlider?.addEventListener('input', () => {
    const v = parseFloat(delaySlider.value);
    updateDelayLabel(v);
    clearTimeout(delayDebounce);
    delayDebounce = setTimeout(() => chrome.storage.sync.set({ answerDelay: v }), 250);
  });

  toggleOpenAI?.addEventListener('click', () => {
    setOpenAICollapsed(!openaiSection.classList.contains('hidden'));
  });

  saveBtn?.addEventListener('click', async () => {
    const key = apiKeyInput?.value.trim() || '';
    const model = modelSelect?.value || DEFAULT_MODEL;
    const visionModel = visionSelect?.value || DEFAULT_VISION_MODEL;
    await chrome.storage.local.set({ openaiApiKey: key });
    await chrome.storage.sync.set({ openaiModel: model, openaiVisionModel: visionModel });
    await chrome.storage.sync.remove(['openaiApiKey']);
    refreshApiStatus(key);
    // Flash "Saved!", THEN collapse - otherwise the panel hides the confirmation
    // in the same tick it is shown.
    if (saveBtn) {
      const orig = saveBtn.textContent;
      saveBtn.textContent = 'Saved!';
      saveBtn.classList.add('saved');
      setTimeout(() => {
        saveBtn.textContent = orig;
        saveBtn.classList.remove('saved');
        if (key) setOpenAICollapsed(true);
      }, 1200);
    } else if (key) {
      setOpenAICollapsed(true);
    }
  });

  clearBtn?.addEventListener('click', async () => {
    await chrome.storage.local.remove(['openaiApiKey']);
    await chrome.storage.sync.remove(['openaiApiKey', 'openaiModel', 'openaiVisionModel']);
    if (apiKeyInput) apiKeyInput.value = '';
    setSelectValue(modelSelect, DEFAULT_MODEL, DEFAULT_MODEL);
    setSelectValue(visionSelect, DEFAULT_VISION_MODEL, DEFAULT_VISION_MODEL);
    setApiStatus('none');
  });

  checkUpdatesBtn?.addEventListener('click', () => checkForUpdates(true));
}

// --- Update checker ---

const RELEASES_API = 'https://api.github.com/repos/Gavri-dev/kAIhoot/releases/latest';
const RELEASES_PAGE = 'https://github.com/Gavri-dev/kAIhoot/releases/latest';

// Check GitHub for a newer release. An unpacked extension can't self-replace, so this
// only notifies and links to the download. The result is cached 6h unless forced.
async function checkForUpdates(force = false) {
  const current = chrome.runtime.getManifest().version;
  let latest, url = RELEASES_PAGE;
  try {
    const cached = await chrome.storage.local.get(['updLatest', 'updUrl', 'updCheckedAt']);
    const fresh = cached.updCheckedAt && (Date.now() - cached.updCheckedAt < 6 * 3600 * 1000);
    if (!force && fresh) {
      latest = cached.updLatest; url = cached.updUrl || RELEASES_PAGE;
    } else {
      if (force && updateStatus) { updateStatus.className = 'update-status checking'; updateStatus.textContent = 'Checking…'; }
      const resp = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      latest = (data.tag_name || '').replace(/^v/i, '');
      url = data.html_url || RELEASES_PAGE;
      await chrome.storage.local.set({ updLatest: latest, updUrl: url, updCheckedAt: Date.now() });
    }
  } catch (_) {
    if (force && updateStatus) { updateStatus.className = 'update-status stale'; updateStatus.textContent = 'Check failed'; }
    return;
  }
  const outdated = isUpdateAvailable(current, latest);
  if (updateBanner && updateText) {
    updateText.textContent = `Update available: v${latest}`;
    updateBanner.href = url;
    updateBanner.classList.toggle('hidden', !outdated);
  }
  if (force && updateStatus) {
    updateStatus.className = 'update-status ' + (outdated ? 'stale' : 'ok');
    updateStatus.textContent = outdated ? `Update available: v${latest}` : "You're up to date";
  }
}

// --- Init ---

(async function init() {
  if (versionLabel) versionLabel.textContent = `v${chrome.runtime.getManifest().version}`;
  const hasKey = await loadSettings();
  wireSettings();
  pollCurrentQuestion();
  checkForUpdates();
  if (!hasKey) setOpenAICollapsed(false);
})();
