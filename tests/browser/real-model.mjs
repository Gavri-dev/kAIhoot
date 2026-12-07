// Runs the extension's real service-worker code (scripts/autoresponder.js ->
// scripts/openai.js) in Node against the real OpenAI API, for run.mjs --real-model.
// The key is read from $OPENAI_API_KEY and never logged.
import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage(); // one store per question: { settings, raw, resolve }
const ANSWER_ACTIONS = new Set(['highlightAnswer', 'reorderJumble', 'setSlider', 'typeOpenEnded', 'placePin', 'showError']);
let onMessage;

globalThis.chrome = {
  runtime: { lastError: null, onMessage: { addListener(fn) { onMessage = fn; } } },
  commands: { onCommand: { addListener() {} } },
  storage: {
    local: { get: async () => ({ openaiApiKey: process.env.OPENAI_API_KEY }) },
    sync: { get: async () => ({ ...current.getStore()?.settings }), set: async () => {}, remove: async () => {} }
  },
  tabs: {
    query() {},
    // The tab's side of the conversation: image lookups get "none", answers end the call.
    sendMessage(_tabId, message, _options, callback) {
      if (ANSWER_ACTIONS.has(message.action)) current.getStore()?.resolve(message);
      callback?.({ imageUrl: null });
      return Promise.resolve();
    }
  }
};

// Keep every model reply verbatim, attributed to the question that caused it.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const response = await realFetch(url, init);
  const store = current.getStore();
  if (store && response.ok) {
    const data = await response.clone().json();
    store.raw.push(data?.choices?.[0]?.message?.content ?? null);
    store.model = data?.model;
  }
  return response;
};

let loaded;
export async function ask(root, question, settings) {
  loaded ??= import(`${root}/autoresponder.js`);
  await loaded;
  const started = Date.now();
  const store = { settings, raw: [] };
  const message = await new Promise(resolve => {
    store.resolve = resolve;
    current.run(store, () => onMessage({ action: 'processQuestion', question }, { tab: { id: 1 }, frameId: 0 }, () => {}));
  });
  return { message, raw: store.raw, model: store.model, ms: Date.now() - started };
}
