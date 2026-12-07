// Mock Kahoot player page for the browser harness: a fake WebSocket + server, a
// fake chrome.* API (the service worker is scripted by the test case), and a
// zh-TW player UI that behaves like the real client — operating it sends the
// client's own answer packet and moves the page to its "sent" screen.
(function () {
  const mock = window.mock = {
    opts: {
      ack: true,               // server acknowledges answer packets
      ackDelayMs: 5,           // ...this long after receiving them
      reject: false,           // ...with successful:false
      ignoreClicks: false,     // page handlers do nothing (a click that "did not take")
      toggleDelayMs: 60,       // multi-select: selection state lands this long after the click
      readableSelection: true, // multi-select: buttons expose aria-pressed
      submitNeverEnables: false
    },
    settings: { highlightOption: true, autoClickOption: true, pinHighlightOption: true, pinAutoClickOption: false, answerDelay: 0, silentMode: false },
    server: [],   // every answer packet the server received, in wire order; from: 'packet' (forged) | 'page'
    clicks: [],   // answer buttons / tiles the page's own handlers saw
    submits: [],  // what the page submitted each time its submit handler ran
    state: 'idle', // idle | question | sent
    shown: null,  // the answer the page showed when it left the question
    asked: [],    // questions content.js sent to the service worker
    realModel: false, // true: questions go to the real autoresponder.js + OpenAI via run.mjs --real-model
    model: null,  // what the real service worker returned for the last question
    done: null,   // resolves when that reply has been delivered to content.js
    setOrderCalls: 0,
    ws: null
  };

  // --- WebSocket + server -------------------------------------------------
  class MockWebSocket extends EventTarget {
    constructor() { super(); this.readyState = 1; mock.ws = this; }
    send(data) {
      for (const item of [].concat(JSON.parse(data))) {
        if (item.channel !== '/service/controller') continue;
        mock.server.push({ from: pageIsSending ? 'page' : 'packet', ...JSON.parse(item.data.content) });
        if (mock.opts.ack) setTimeout(() => this.push({ ext: { timetrack: Date.now() }, channel: '/service/controller', id: item.id, successful: !mock.opts.reject }), mock.opts.ackDelayMs);
      }
    }
    push(item) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify([item]) })); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  Object.assign(MockWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket = MockWebSocket; // injected.js wraps this one

  // --- chrome.* -----------------------------------------------------------
  window.chrome = {
    runtime: {
      lastError: null,
      getURL: path => new URL(`/${path}`, location.origin).href,
      sendMessage(msg, callback) {
        if (msg.action === 'processQuestion') {
          mock.asked.push(msg.question);
          if (mock.realModel) {
            mock.done = fetch('/__ask', { method: 'POST', body: JSON.stringify({ question: msg.question, settings: mock.settings }) })
              .then(response => response.json())
              .then(result => { mock.model = result; return mock.deliver(result.message); });
          }
        }
        callback?.();
        return Promise.resolve();
      },
      onMessage: { addListener(fn) { mock.deliver = msg => new Promise(resolve => fn(msg, {}, resolve)); } }
    },
    storage: { sync: { get: (_keys, callback) => callback(mock.settings) }, onChanged: { addListener() {} } }
  };

  // What autoresponder.js would send back for the latest (or a given) question.
  mock.answer = (answer, question = mock.asked.at(-1)) => {
    const s = mock.settings;
    // Pin has its own two settings, off by default for auto-click (as in autoresponder.js).
    const pin = answer.coords != null;
    const options = { highlight: (pin ? s.pinHighlightOption : s.highlightOption) !== false, autoClick: pin ? !!s.pinAutoClickOption : s.autoClickOption !== false, answerDelay: s.answerDelay ?? 0, silentMode: !!s.silentMode };
    const action = answer.answerWord != null ? 'reorderJumble' : answer.value != null ? 'setSlider' : answer.answer != null ? 'typeOpenEnded' : answer.coords ? 'placePin' : 'highlightAnswer';
    return mock.deliver({ action, ...answer, options, elapsed: '1ms', qid: question?.qid });
  };

  mock.chip = () => document.getElementById('kaihoot-status-main')?.textContent ?? null;

  // --- the Kahoot client --------------------------------------------------
  let socket = null, clientMsgId = 1, qIndex = -1, pageIsSending = false, lastQuestionMessage = null;
  mock.repeatQuestion = () => mock.ws.push(lastQuestionMessage); // the server sends the same question again
  const root = () => document.getElementById('root');

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    node.append(...children);
    return node;
  }

  // Same frame the real client sends (captured from a live game); it numbers its
  // messages itself, so its id can collide with a forged one.
  function clientSend(content) {
    if (socket.readyState !== 1) return;
    pageIsSending = true;
    socket.send(JSON.stringify([{
      id: String(++clientMsgId), channel: '/service/controller', clientId: 'c1', ext: {},
      data: { gameid: '123456', type: 'message', host: 'kahoot.it', id: 45, content: JSON.stringify({ ...content, questionIndex: qIndex }) }
    }]));
    pageIsSending = false;
  }

  function leaveQuestion(shown) {
    mock.shown = shown;
    mock.state = 'sent';
    root().replaceChildren(el('p', { 'data-functional-selector': 'answer-sent' }, '已送出，等待其他玩家作答…'));
  }

  mock.ready = new Promise(resolve => {
    const poll = setInterval(() => {
      if (document.body && typeof window.sendAutoClickMessage === 'function' && mock.deliver) { clearInterval(poll); resolve(); }
    }, 10);
  });

  mock.join = () => {
    socket = new WebSocket('wss://mock.invalid/cometd');
    mock.ws.push({ channel: '/meta/handshake', id: '1', clientId: 'c1', successful: true });
    mock.ws.push({ channel: '/service/player', data: { gameid: '123456', type: 'loginResponse' } });
  };

  // q: { type, title, choices, wsChoices?, domOrder?, reactPath?, range? }; loadingBar: show the countdown bar
  mock.question = (q, { renderAfterMs = 0, enableAfterMs = 0, preselect = [], loadingBar = false } = {}) => {
    const myIndex = ++qIndex;
    mock.state = 'question';
    mock.shown = null;
    root().replaceChildren(el('h1', { 'data-functional-selector': 'block-title' }, q.title));
    // The real page shows a countdown bar first; content.js reads its duration.
    if (loadingBar) root().append(el('div', { 'data-functional-selector': 'loading-bar-progress', style: '--animation-duration:1;--animation-delay:0' }));
    mock.ws.push(lastQuestionMessage = { channel: '/service/player', data: { gameid: '123456', id: 2, type: 'message', content: JSON.stringify({
      type: q.type, title: q.title, questionIndex: myIndex,
      choices: (q.wsChoices || q.choices || []).map(c => (typeof c === 'string' ? { answer: c } : c)),
      ...(q.range ? { range: q.range } : {}),
      ...(q.image ? { image: q.image } : {})
    }) } });
    setTimeout(() => { if (myIndex === qIndex && mock.state === 'question') render(q, enableAfterMs, preselect); }, renderAfterMs);
  };

  function render(q, enableAfterMs, preselect) {
    root().querySelector('[data-functional-selector="loading-bar-progress"]')?.remove();
    const form = el('form');
    form.addEventListener('submit', e => e.preventDefault());
    root().append(form);
    const live = () => !mock.opts.ignoreClicks && mock.state === 'question';

    if (q.type === 'quiz' || q.type === 'true_false' || q.type === 'multiple_select_quiz') {
      const multi = q.type === 'multiple_select_quiz';
      const selected = new Set(preselect);
      const submit = el('button', { type: 'button', 'data-functional-selector': 'multi-select-submit-button' }, '提交');
      const buttons = q.choices.map((choice, i) => {
        const button = el('button', { type: 'button', 'data-functional-selector': `answer-${i}` });
        if (typeof choice === 'object') button.append(el('img', { 'data-functional-selector': 'image-answer', 'aria-label': choice.label, alt: '' }));
        else button.append(el('span', {}, choice));
        button.disabled = enableAfterMs > 0;
        button.addEventListener('click', () => {
          if (!live()) return;
          mock.clicks.push(i);
          if (!multi) { clientSend({ type: q.type, choice: i }); leaveQuestion([i]); return; }
          // Like a stale-closure setState: a click that lands before the previous one
          // committed starts from the old selection and overwrites it.
          const next = new Set(selected);
          next.has(i) ? next.delete(i) : next.add(i);
          setTimeout(() => { selected.clear(); next.forEach(x => selected.add(x)); sync(); }, mock.opts.toggleDelayMs);
        });
        return button;
      });
      const sync = () => {
        if (mock.opts.readableSelection) buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(selected.has(i))));
        submit.disabled = selected.size === 0;
      };
      form.append(...buttons);
      if (multi) {
        submit.addEventListener('click', () => {
          if (!live()) return;
          const choice = [...selected].sort((a, b) => a - b);
          mock.submits.push(choice);
          clientSend({ type: q.type, choice });
          leaveQuestion(choice);
        });
        form.append(submit);
        sync();
      }
      if (enableAfterMs > 0) setTimeout(() => buttons.forEach(b => { b.disabled = false; }), enableAfterMs);
    }

    if (q.type === 'jumble') {
      // Tiles are shown in domOrder (indices into the WS choices); clicking a tile
      // sends it to the end of the row, so clicking all of them in turn arranges them.
      const row = el('div', { class: q.reactPath ? 'arranger__Container-sc-mock' : 'tiles' });
      const cards = (q.domOrder || q.choices.map((_, i) => i)).map((wsIdx, pos) => {
        const card = el('div', { draggable: 'true', 'data-functional-selector': `draggable-jumble-card-${pos}`, 'data-ws-index': wsIdx },
          el('span', { 'data-functional-selector': `question-choice-text-${pos}` }, q.choices[wsIdx]));
        card.addEventListener('click', () => { if (live()) { mock.clicks.push(wsIdx); row.append(card); } });
        return card;
      });
      row.append(...cards);
      if (q.reactPath) {
        // What injected.js looks for on the real page: a fiber whose props expose setOrder.
        row.__reactFiber$mock = { return: null, memoizedState: null, memoizedProps: { setOrder(order) {
          mock.setOrderCalls += 1;
          if (live()) row.append(...order.map(pos => cards[pos]));
        } } };
      }
      const submit = el('button', { type: 'button', 'data-functional-selector': 'jumble-submit-button' }, '提交');
      submit.addEventListener('click', () => {
        if (!live()) return;
        const choice = [...row.children].map(card => Number(card.dataset.wsIndex));
        mock.submits.push(choice);
        clientSend({ type: 'jumble', choice });
        leaveQuestion(choice);
      });
      form.append(row, submit);
    }

    if (q.type === 'slider') {
      const input = el('input', { type: 'range', 'data-functional-selector': 'slider-scale', min: q.range.min, max: q.range.max, step: q.range.step, 'aria-label': q.range.unit || '' });
      const submit = el('button', { type: 'button', 'data-functional-selector': 'slider-submit' }, '提交');
      submit.addEventListener('click', () => {
        if (!live()) return;
        mock.submits.push(Number(input.value));
        clientSend({ type: 'slider', choice: Number(input.value) });
        leaveQuestion(Number(input.value));
      });
      form.append(input, submit);
    }

    if (q.type === 'pin_it') {
      // The player drops a pin on the image, then presses Submit.
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('data-functional-selector', 'pin-input-svg');
      svg.setAttribute('viewBox', '0 0 400 300');
      svg.style.cssText = 'width:200px;height:150px;display:block';
      const image = document.createElementNS('http://www.w3.org/2000/svg', 'image');
      for (const [key, value] of Object.entries({ 'data-functional-selector': 'media-container__media-image', x: 0, y: 0, width: 400, height: 300, href: q.image })) image.setAttribute(key, value);
      svg.append(image);
      let pin = null;
      svg.addEventListener('mousedown', event => {
        if (!live()) return;
        const rect = svg.getBoundingClientRect();
        pin = { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
        mock.clicks.push(pin);
      });
      const submit = el('button', { type: 'button', 'data-functional-selector': 'pin-answer-submit' }, '提交');
      submit.addEventListener('click', () => {
        if (!live() || !pin) return;
        mock.submits.push(pin);
        clientSend({ type: 'pin_it', pinX: pin.x, pinY: pin.y });
        leaveQuestion(pin);
      });
      form.append(svg, submit);
    }

    if (q.type === 'open_ended') {
      const input = el('input', { type: 'text', 'data-functional-selector': 'text-answer-input', maxlength: '20' });
      const submit = el('button', { type: 'button', 'data-functional-selector': 'text-answer-submit' }, '提交');
      submit.disabled = true;
      input.addEventListener('input', () => { submit.disabled = mock.opts.submitNeverEnables || !input.value; });
      submit.addEventListener('click', () => {
        if (!live()) return;
        mock.submits.push(input.value);
        clientSend({ type: 'open_ended', text: input.value });
        leaveQuestion(input.value);
      });
      form.append(input, submit);
    }
  }
})();
