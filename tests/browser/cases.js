// Browser-level cases. Each runs the extension's real content scripts in its own
// iframe against mock.js, and asserts on what the mock server received and what
// the mock page's own handlers saw — not on the extension's logs.
'use strict';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, ms = 15000) {
  for (const start = Date.now(); Date.now() - start < ms; await sleep(25)) { const value = fn(); if (value) return value; }
  return fn();
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const FINAL_CHIP = /Answered|Sent,|Rejected|Not submitted|never became|not found|Could not|Can't/;

async function openFrame(configure) {
  const frame = document.createElement('iframe');
  frame.src = 'frame.html';
  document.getElementById('frames').append(frame);
  await new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
  const m = frame.contentWindow.mock;
  await m.ready;
  configure?.(m);
  m.join();
  return m;
}

// Show a question, wait for content.js to ask the service worker, then answer it.
async function ask(m, question, answer, render) {
  const before = m.asked.length;
  m.question(question, render);
  if (!await until(() => m.asked.length > before)) throw new Error('content.js never sent the question to the service worker');
  if (answer) await m.answer(answer);
}

// Wait for the chip's final word (or a fixed time in silent mode), then a little
// longer so a late second click or packet would be caught.
async function settle(m, extraMs = 900) {
  if (m.settings.silentMode) await sleep(2500);
  else await until(() => FINAL_CHIP.test(m.chip() || ''), 12000);
  await sleep(extraMs);
}

const forged = m => m.server.filter(p => p.from === 'packet');

// The contract for single-choice: one forged packet (the submission), one page
// click mirroring it, page on its "sent" screen showing that same answer.
function expectSingle(t, m, index, questionIndex = 0) {
  t.check('server got exactly one forged packet, with the right choice', same(forged(m).map(p => [p.choice, p.questionIndex]), [[index, questionIndex]]), forged(m));
  t.check('the forged packet was first on the wire', m.server[0]?.from === 'packet', m.server);
  t.check('page handler saw exactly one click, on the right button', same(m.clicks, [index]), m.clicks);
  t.check('page left the question showing that answer', m.state === 'sent' && same(m.shown, [index]), { state: m.state, shown: m.shown });
  t.check('nothing on the wire disagrees', m.server.every(p => p.choice === index && p.questionIndex === questionIndex), m.server);
  t.check('chip: Answered ✅', m.chip() === 'kAIhoot: Answered ✅', m.chip());
}

function expectNothing(t, m) {
  t.check('server received no answer packet', m.server.length === 0, m.server);
  t.check('page handler saw no click', m.clicks.length === 0, m.clicks);
}

const TF = { type: 'true_false', title: '極化碼（polar code）的 SC 解碼複雜度為 O(N log N)。', choices: ['正確', '錯誤'] };
const QUIZ4 = {
  type: 'quiz', title: 'CRC-aided SCL 解碼中，CRC 的主要作用是什麼？',
  choices: [
    '在 list 的所有候選路徑中，協助挑選出通過檢查的那一條',
    '降低 channel 的 noise variance，讓每個 bit 的 LLR 更可靠',
    '取代 frozen bit，使 code rate 可以任意調整',
    '把 SC 解碼的複雜度從 O(N log N) 降到 O(N)'
  ]
};

const CASES = [];
const add = (group, name, run, configure) => CASES.push({ group, name, run, configure });

// --- single choice / true-false: answer matching --------------------------
for (const [name, question, answer, index] of [
  ['true/false, zh-TW labels', TF, '錯誤', 1],
  ['2 choices, long zh-TW + English', { ...QUIZ4, choices: QUIZ4.choices.slice(0, 2) }, QUIZ4.choices[1], 1],
  ['4 choices, long zh-TW + English', QUIZ4, QUIZ4.choices[0], 0],
  ['6 choices', { type: 'quiz', title: '下列何者是 polar code 的解碼演算法？', choices: ['Viterbi', 'BCJR', 'SCL（successive cancellation list）', 'Belief propagation for LDPC', 'Berlekamp–Massey', 'Turbo decoding'] }, 'SCL（successive cancellation list）', 2],
  ['choices that are substrings of each other', { type: 'quiz', title: '首都？', choices: ['台北', '新台北市', '台北市', '北市'] }, '台北市', 2],
  ['shortest substring choice', { type: 'quiz', title: '首都？', choices: ['新台北市', '台北市', '台北', '北市'] }, '台北', 2],
  ['near-duplicate choices', { type: 'quiz', title: 'list size？', choices: ['SCL 解碼，list size = 8', 'SCL 解碼，list size = 16', 'SCL 解碼，list size = 18', 'SC 解碼'] }, 'SCL 解碼，list size = 16', 1],
  ['choices that differ only by symbols (C / C++ / C#)', { type: 'quiz', title: '哪個語言？', choices: ['C', 'C++', 'C#', 'Objective-C'] }, 'C#', 2],
  ['choices that differ only by an operator', { type: 'quiz', title: '條件？', choices: ['x > 0', 'x < 0', 'x ≥ 0', 'x ≤ 0'] }, 'x ≤ 0', 3],
  ['symbol-only choices', { type: 'quiz', title: '運算子？', choices: ['+', '−', '×', '÷'] }, '×', 2],
  ['pure-number choices', { type: 'quiz', title: '2 + 2 = ?', choices: ['3', '4', '5', '6'] }, '4', 1],
  ['number choice that also reads as an option number', { type: 'quiz', title: '哪個數字？', choices: ['2', '1', '4', '3'] }, '3', 3]
]) {
  add('single', name, async (t, m) => {
    await ask(m, question, { answers: [answer] });
    await settle(m);
    expectSingle(t, m, index);
  });
}

add('single', 'image answers (labels read from the page)', async (t, m) => {
  const labels = ['貓', '狗', '鳥', '魚'];
  await ask(m, { type: 'quiz', title: '哪一張是鳥？', wsChoices: labels.map((_, i) => ({ image: `img${i}.png` })), choices: labels.map(label => ({ label })) });
  t.check('service worker was asked with the page labels', same(m.asked[0].choices, labels), m.asked[0].choices);
  await m.answer({ answers: ['鳥'] });
  await settle(m);
  expectSingle(t, m, 2);
});

// --- single choice: timing ------------------------------------------------
add('timing', 'answer arrives before the buttons are rendered', async (t, m) => {
  await ask(m, QUIZ4, { answers: [QUIZ4.choices[2]] }, { renderAfterMs: 2000 });
  await settle(m);
  expectSingle(t, m, 2);
});

add('timing', 'answer arrives while the buttons are still disabled', async (t, m) => {
  await ask(m, QUIZ4, { answers: [QUIZ4.choices[3]] }, { enableAfterMs: 1300 });
  await sleep(600);
  t.check('nothing is sent while the buttons are disabled', m.server.length === 0 && m.clicks.length === 0, { server: m.server, clicks: m.clicks });
  await settle(m);
  expectSingle(t, m, 3);
});

add('timing', 'late answer for the previous question (same choices) is not applied to the next one', async (t, m) => {
  await ask(m, TF, null);
  await sleep(1700);
  await ask(m, { ...TF, title: 'SCL 解碼一定比 SC 解碼快。' }, null);
  await m.answer({ answers: ['正確'] }, m.asked[0]);   // question 1's answer shows up now
  await sleep(1500);
  expectNothing(t, m);
  await m.answer({ answers: ['錯誤'] });               // question 2's own answer
  await settle(m);
  expectSingle(t, m, 1, 1);
});

add('timing', 'answer delay 2 s: waits, then answers exactly once', async (t, m) => {
  await ask(m, TF, { answers: ['正確'] });
  const answeredAt = Date.now();
  await sleep(1500);
  t.check('nothing happens before the delay is over', m.server.length === 0 && m.clicks.length === 0, { server: m.server, clicks: m.clicks });
  await until(() => m.clicks.length > 0, 5000);
  t.check('click came at least 2 s after the answer', Date.now() - answeredAt >= 1950, Date.now() - answeredAt);
  await settle(m);
  expectSingle(t, m, 0);
}, m => { m.settings.answerDelay = 2; });

for (const silentMode of [false, true]) {
  add('timing', `new question during the answer delay${silentMode ? ' (silent mode)' : ''}: the old answer is dropped`, async (t, m) => {
    await ask(m, TF, { answers: ['正確'] });             // would fire 3 s from now
    await sleep(1700);
    await ask(m, { ...TF, title: 'SCL 解碼一定比 SC 解碼快。' }, null);
    await sleep(2500);
    expectNothing(t, m);
    t.check('page is still on the new question', m.state === 'question', m.state);
  }, m => { m.settings.answerDelay = 3; m.settings.silentMode = silentMode; });
}

add('timing', 'game reset while waiting for the buttons', async (t, m) => {
  await ask(m, QUIZ4, { answers: [QUIZ4.choices[0]] }, { renderAfterMs: 2000 });
  await sleep(600);
  m.ws.close();
  await sleep(3000);
  expectNothing(t, m);
});

// --- settings ---------------------------------------------------------------
add('settings', 'auto-click off: highlight only', async (t, m) => {
  await ask(m, QUIZ4, { answers: [QUIZ4.choices[1]] });
  await sleep(2000);
  expectNothing(t, m);
  const buttons = [...frameDoc(m).querySelectorAll('[data-functional-selector^="answer-"]')];
  t.check('only the right button is highlighted', same(buttons.map(b => b.style.borderStyle === 'solid'), [false, true, false, false]), buttons.map(b => b.style.border));
  t.check('page is still on the question', m.state === 'question', m.state);
  t.check('chip does not claim a submission', m.chip() === 'kAIhoot: Answer received ✅ (1ms)', m.chip());
}, m => { m.settings.autoClickOption = false; });

add('settings', 'silent mode: answers without drawing anything', async (t, m) => {
  await ask(m, QUIZ4, { answers: [QUIZ4.choices[1]] });
  await settle(m);
  t.check('server got exactly one forged packet, with the right choice', same(forged(m).map(p => p.choice), [1]), forged(m));
  t.check('page handler saw exactly one click', same(m.clicks, [1]), m.clicks);
  t.check('page left the question showing that answer', m.state === 'sent' && same(m.shown, [1]), { state: m.state, shown: m.shown });
  t.check('no status chip was drawn', frameDoc(m).getElementById('kaihoot-status') === null, m.chip());
}, m => { m.settings.silentMode = true; });

// --- status chip vs what really happened -------------------------------------
for (const [name, configure, chip, sent, clicked] of [
  ['socket not open: page click still answers', m => { m.breakSocket = true; }, 'Answered ✅ (page)', 0, 1],
  ['server never acks, page click works', m => { m.opts.ack = false; }, 'Answered ✅ (page)', 1, 1],
  ['page ignores the click, packet acked', m => { m.opts.ignoreClicks = true; }, 'Answered ✅ (page not updated)', 1, 0],
  ['page ignores the click, no ack', m => { m.opts.ignoreClicks = true; m.opts.ack = false; }, 'Sent, unconfirmed ⚠️', 1, 0],
  ['page ignores the click, server rejects', m => { m.opts.ignoreClicks = true; m.opts.reject = true; }, 'Rejected ❌', 1, 0],
  ['page ignores the click, socket not open', m => { m.opts.ignoreClicks = true; m.breakSocket = true; }, 'Not submitted ❌', 0, 0]
]) {
  add('status', name, async (t, m) => {
    await ask(m, TF, null);
    if (m.breakSocket) m.ws.readyState = 3;
    await m.answer({ answers: ['錯誤'] });
    await settle(m);
    t.check(`forged packets on the wire: ${sent}`, forged(m).length === sent, m.server);
    t.check(`page clicks registered: ${clicked}`, m.clicks.length === clicked, m.clicks);
    t.check(`page ${clicked ? 'left' : 'is still on'} the question`, m.state === (clicked ? 'sent' : 'question'), m.state);
    t.check(`chip: ${chip}`, m.chip() === `kAIhoot: ${chip}`, m.chip());
  }, configure);
}

add('status', 'server repeats the question before the ack arrives: the ack still counts', async (t, m) => {
  await ask(m, TF, { answers: ['錯誤'] });
  await until(() => forged(m).length === 1, 3000);
  m.repeatQuestion();
  await settle(m);
  t.check('exactly one forged packet', forged(m).length === 1, m.server);
  t.check('chip: Answered ✅ (page not updated)', m.chip() === 'kAIhoot: Answered ✅ (page not updated)', m.chip());
}, m => { m.opts.ignoreClicks = true; m.opts.ackDelayMs = 600; });

// --- multi-select -------------------------------------------------------------
const MULTI = { type: 'multiple_select_quiz', title: '下列哪些是 SCL 解碼的步驟？（複選）', choices: ['資訊 bit 讓每條路徑分成兩個候選', '把所有 frozen bit 重新估計', '計算各候選的 likelihood', '對 channel 重新取樣', '保留 list 大小允許的最佳候選'] };

function expectMulti(t, m, set) {
  t.check('server got exactly one forged packet, with the full set', same(forged(m).map(p => [...p.choice].sort()), [[...set].sort()]), forged(m));
  t.check('the forged packet was first on the wire', m.server[0]?.from === 'packet', m.server);
  t.check('page Submit ran exactly once, with that same set', same(m.submits, [set]), m.submits);
  t.check('page left the question showing that same set', m.state === 'sent' && same(m.shown, set), { state: m.state, shown: m.shown });
  t.check('nothing on the wire disagrees', m.server.every(p => same([...p.choice].sort(), set)), m.server);
  t.check('chip: Answered ✅', m.chip() === 'kAIhoot: Answered ✅', m.chip());
}

add('multi', '3 correct of 5; selection state lands after each click', async (t, m) => {
  await ask(m, MULTI, { answers: [MULTI.choices[0], MULTI.choices[2], MULTI.choices[4]], isMultiSelect: true });
  await settle(m);
  expectMulti(t, m, [0, 2, 4]);
});

add('multi', 'options already selected before the answer arrives (one right, one wrong)', async (t, m) => {
  await ask(m, MULTI, { answers: [MULTI.choices[0], MULTI.choices[3]], isMultiSelect: true }, { preselect: [0, 1] });
  await settle(m);
  expectMulti(t, m, [0, 3]);
});

add('multi', 'page exposes no selected state: still one Submit', async (t, m) => {
  await ask(m, MULTI, { answers: [MULTI.choices[1], MULTI.choices[2], MULTI.choices[4]], isMultiSelect: true });
  await settle(m);
  expectMulti(t, m, [1, 2, 4]);
}, m => { m.opts.readableSelection = false; });

add('multi', 'page ignores the clicks: no partial Submit, chip says so', async (t, m) => {
  await ask(m, MULTI, { answers: [MULTI.choices[0], MULTI.choices[2]], isMultiSelect: true });
  await settle(m);
  t.check('server got exactly one forged packet, with the full set', same(forged(m).map(p => p.choice), [[0, 2]]), forged(m));
  t.check('page Submit never ran', m.submits.length === 0, m.submits);
  t.check('chip: Answered ✅ (page not updated)', m.chip() === 'kAIhoot: Answered ✅ (page not updated)', m.chip());
}, m => { m.opts.ignoreClicks = true; });

// --- jumble -------------------------------------------------------------------
const STEPS = ['保留 list 大小允許的最佳候選並繼續', '資訊 bit 讓每條現有路徑分成兩個候選', '全程處理完，再用 CRC 協助挑選候選', '計算各候選的 likelihood'];
const STEP_ORDER = [1, 3, 0, 2];                    // correct order, as indices into the WS tiles
const JUMBLE = { type: 'jumble', title: '請排出 SCL 解碼的步驟順序', choices: STEPS, domOrder: [2, 0, 3, 1] }; // the page shuffles them differently

function expectJumble(t, m, order) {
  t.check('server got exactly one forged packet, in the right order', same(forged(m).map(p => p.choice), [order]), forged(m));
  t.check('the forged packet was first on the wire', m.server[0]?.from === 'packet', m.server);
  t.check('page Submit ran exactly once, with the tiles in that same order', same(m.submits, [order]), m.submits);
  t.check('page left the question showing that order', m.state === 'sent' && same(m.shown, order), { state: m.state, shown: m.shown });
  t.check('chip: Answered ✅', m.chip() === 'kAIhoot: Answered ✅', m.chip());
}

add('jumble', 'sentence tiles, answer rebuilt from the tiles (new service-worker format)', async (t, m) => {
  await ask(m, JUMBLE, null);
  t.check('service worker was asked with the tiles as the page shows them', same(m.asked[0].choices, JUMBLE.domOrder.map(i => STEPS[i])), m.asked[0].choices);
  await m.answer({ answerWord: STEP_ORDER.map(i => STEPS[i]).join(' ') });
  await settle(m);
  expectJumble(t, m, STEP_ORDER);
});

add('jumble', 'sentence tiles, free-text answer joined with arrows (the reported failure)', async (t, m) => {
  await ask(m, JUMBLE, { answerWord: STEP_ORDER.map(i => STEPS[i]).join(' → ') });
  await settle(m);
  expectJumble(t, m, STEP_ORDER);
});

add('jumble', 'page reordered through React state (injected.js path)', async (t, m) => {
  await ask(m, { ...JUMBLE, reactPath: true }, { answerWord: STEP_ORDER.map(i => STEPS[i]).join(' ') });
  await settle(m);
  expectJumble(t, m, STEP_ORDER);
  t.check('reordered via setOrder, not tile clicks', m.setOrderCalls === 1 && m.clicks.length === 0, { setOrder: m.setOrderCalls, clicks: m.clicks });
});

add('jumble', 'letter tiles', async (t, m) => {
  await ask(m, { type: 'jumble', title: 'Unscramble', choices: ['D', 'C', 'E', 'O'], domOrder: [3, 2, 1, 0] }, { answerWord: 'CODE' });
  await settle(m);
  expectJumble(t, m, [1, 3, 0, 2]);
});

add('jumble', 'hyphen-only and symbol-only tiles', async (t, m) => {
  const tiles = ['=', 'x', '3', '-', 'y'];
  await ask(m, { type: 'jumble', title: '排出算式', choices: tiles, domOrder: [4, 3, 2, 1, 0] }, { answerWord: 'x - y = 3' });
  await settle(m);
  expectJumble(t, m, [1, 3, 4, 0, 2]);
});

add('jumble', 'next question starts while tiles are being clicked: the new tiles are left alone', async (t, m) => {
  await ask(m, JUMBLE, { answerWord: STEP_ORDER.map(i => STEPS[i]).join(' ') });
  await until(() => m.clicks.length >= 1, 8000);
  m.question({ ...JUMBLE, title: '下一題：同樣的 tiles' }, { loadingBar: true });   // same tile labels, so a stale click would find them
  await sleep(300);                                          // let a click already in flight land
  const clicks = m.clicks.length, sent = m.server.length;
  await sleep(4000);
  t.check('the old question got its packet', same(forged(m).map(p => [p.choice, p.questionIndex]), [[STEP_ORDER, 0]]), forged(m));
  t.check('no tile of the new question was clicked', m.clicks.length === clicks, { before: clicks, after: m.clicks.length });
  t.check('nothing was submitted on the new question', m.submits.length === 0 && m.server.length === sent && m.state === 'question', { submits: m.submits, server: m.server, state: m.state });
});

add('jumble', 'tiles never show up in the page: packet only, chip does not claim the page', async (t, m) => {
  await ask(m, JUMBLE, { answerWord: STEP_ORDER.map(i => STEPS[i]).join(' ') }, { renderAfterMs: 60000 });
  await settle(m);
  t.check('server got exactly one forged packet, in the right order', same(m.server.map(p => [p.from, p.choice]), [['packet', STEP_ORDER]]), m.server);
  t.check('chip: Answered ✅ (page not updated)', m.chip() === 'kAIhoot: Answered ✅ (page not updated)', m.chip());
});

// --- slider ---------------------------------------------------------------------
const SLIDER = { type: 'slider', title: 'list size 設為多少？', range: { min: 0, max: 100, step: 5, unit: '' } };

function expectSlider(t, m, value) {
  t.check('server got exactly one forged packet, with the snapped value', same(forged(m).map(p => p.choice), [value]), forged(m));
  t.check('page Submit ran exactly once, with that value', same(m.submits, [value]), m.submits);
  t.check('page left the question showing that value', m.state === 'sent' && m.shown === value, { state: m.state, shown: m.shown });
  t.check('chip: Answered ✅', m.chip() === 'kAIhoot: Answered ✅', m.chip());
}

add('slider', 'value is snapped, sent, and mirrored', async (t, m) => {
  await ask(m, SLIDER, { value: 37 });
  await settle(m);
  expectSlider(t, m, 35);
});

add('slider', 'answer arrives before the slider is rendered: packet is still sent', async (t, m) => {
  await ask(m, SLIDER, { value: 37 }, { renderAfterMs: 1500 });
  await settle(m);
  expectSlider(t, m, 35);
});

// --- open-ended -------------------------------------------------------------------
const OPEN = { type: 'open_ended', title: 'SCL 的 L 代表什麼？' };

add('open', 'zh-TW answer is typed and submitted by the page', async (t, m) => {
  await ask(m, OPEN, { answer: '串列 list' });
  await settle(m);
  t.check('no forged packet (the page is the submission here)', forged(m).length === 0, m.server);
  t.check('page Submit ran exactly once, with the typed text', same(m.submits, ['串列 list']), m.submits);
  t.check('server got that text from the page', same(m.server.map(p => p.text), ['串列 list']), m.server);
  t.check('page left the question', m.state === 'sent', m.state);
  t.check('chip: Answered ✅ (page)', m.chip() === 'kAIhoot: Answered ✅ (page)', m.chip());
});

add('open', 'Submit never enables: nothing is sent and the chip says so', async (t, m) => {
  await ask(m, OPEN, { answer: '串列 list' });
  await settle(m);
  t.check('page Submit never ran', m.submits.length === 0, m.submits);
  t.check('server got nothing', m.server.length === 0, m.server);
  t.check('chip: Not submitted ❌', m.chip() === 'kAIhoot: Not submitted ❌', m.chip());
}, m => { m.opts.submitNeverEnables = true; });

// --- pin ------------------------------------------------------------------------
const PIN = { type: 'pin_it', title: '請點選紅色圓圈', image: 'pin.png' };   // red circle centred at 75%, 30%

function expectPin(t, m, x, y, tolerance) {
  const near = p => p && Math.abs((p.pinX ?? p.x) - x) <= tolerance && Math.abs((p.pinY ?? p.y) - y) <= tolerance;
  t.check('server got exactly one forged packet, at the right spot', forged(m).length === 1 && near(forged(m)[0]), forged(m));
  t.check('page Submit ran exactly once, with the pin at that same spot', m.submits.length === 1 && near(m.submits[0])
    && Math.abs(m.submits[0].x - forged(m)[0]?.pinX) < 0.02 && Math.abs(m.submits[0].y - forged(m)[0]?.pinY) < 0.02, m.submits);
  t.check('page left the question', m.state === 'sent', m.state);
  t.check('chip: Answered ✅', m.chip() === 'kAIhoot: Answered ✅', m.chip());
}

add('pin', 'pin auto-click on: pin is placed, sent, and mirrored', async (t, m) => {
  await ask(m, PIN, { coords: { x: 75, y: 30 } });
  await settle(m);
  expectPin(t, m, 0.75, 0.30, 0.01);
}, m => { m.settings.pinAutoClickOption = true; });

add('pin', 'default settings (pin auto-click off): nothing is submitted', async (t, m) => {
  await ask(m, PIN, { coords: { x: 75, y: 30 } });
  await sleep(3000);
  t.check('server received no answer packet', m.server.length === 0, m.server);
  t.check('page Submit never ran', m.submits.length === 0 && m.state === 'question', { submits: m.submits, state: m.state });
  t.check('the pin was suggested, not submitted', m.chip() === 'kAIhoot: Pin here 📍', m.chip());
});

// --- real model (run.mjs --real-model) ---------------------------------------------
// Same flow, but the question goes through the real autoresponder.js + openai.js to
// the OpenAI API, and whatever the model really replied drives the page.
function addReal(name, question, expect, configure) {
  add('real', name, async (t, m) => {
    if (question.image) {
      const blob = await (await fetch(question.image)).blob();
      question = { ...question, image: await new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsDataURL(blob); }) };
    }
    m.question(question);
    if (!await until(() => m.done, 20000)) throw new Error('content.js never sent the question to the service worker');
    await m.done;
    await settle(m);
    const { action, options, elapsed, qid, ...mapped } = m.model.message;
    t.model = { raw: m.model.raw, model: m.model.model, ms: m.model.ms, mapped: { action, ...mapped }, packets: m.server.map(({ type, questionIndex, ...rest }) => rest), shown: m.shown };
    t.check('the API call succeeded', action !== 'showError', m.model.message);
    expect(t, m);
  }, m => { m.realModel = true; configure?.(m); });
}

for (const [name, question, index] of [
  ['true/false (true)', { type: 'true_false', title: '台灣最高的山是玉山。', choices: ['正確', '錯誤'] }, 0],
  ['true/false (false)', { type: 'true_false', title: '在標準大氣壓下，水的沸點是攝氏 50 度。', choices: ['正確', '錯誤'] }, 1],
  ['quiz, 2 choices', { type: 'quiz', title: '下列哪一個是質數？', choices: ['91（等於 7 × 13）', '97'] }, 1],
  ['quiz, 4 long zh-TW + English choices', { type: 'quiz', title: '在 TCP/IP 中，哪一層負責 end-to-end 的可靠傳輸（reliable delivery）？', choices: [
    'Network layer（網路層），例如 IP 負責 routing 與 addressing',
    'Data link layer（資料連結層），例如 Ethernet 的 frame 傳遞',
    'Transport layer（傳輸層），例如 TCP 透過 ACK 與 retransmission 確保可靠',
    'Application layer（應用層），例如 HTTP 的 request / response'
  ] }, 2],
  ['quiz, 6 choices', { type: 'quiz', title: '下列哪一個是 Python 內建的不可變（immutable）序列型別？', choices: ['list', 'dict', 'set', 'tuple', 'bytearray', 'deque'] }, 3],
  ['quiz, symbol-only choices', { type: 'quiz', title: '在 C 語言中，哪個運算子表示「不等於」？', choices: ['==', '!=', '<=', '>='] }, 1],
  ['quiz, pure-number choices', { type: 'quiz', title: '2 的 10 次方是多少？', choices: ['512', '2048', '4096', '1024'] }, 3],
  ['quiz, choices sharing a substring', { type: 'quiz', title: '下列哪一個是哺乳類動物？', choices: ['鯊魚', '鯨鯊', '鯨魚', '章魚'] }, 2]
]) addReal(name, question, (t, m) => expectSingle(t, m, index));

addReal('multi-select, 3 correct of 5', { type: 'multiple_select_quiz', title: '下列哪些數字是質數？（複選）', choices: ['2', '9', '11', '15', '17'] }, (t, m) => expectMulti(t, m, [0, 2, 4]));
for (const run of [1, 2, 3]) addReal(`jumble, sentence tiles (run ${run})`, { ...JUMBLE, title: '請將 SCL（successive cancellation list）解碼處理每個資訊 bit 的步驟依正確順序排列' }, (t, m) => expectJumble(t, m, STEP_ORDER));
addReal('slider', { type: 'slider', title: '一個位元組（byte）有幾個位元（bit）？', range: { min: 0, max: 16, step: 1, unit: 'bit' } }, (t, m) => expectSlider(t, m, 8));
addReal('open-ended', { type: 'open_ended', title: '台灣最高的山是哪一座？（請回答兩個字）' }, (t, m) => {
  t.check('page Submit ran exactly once, with the typed text', same(m.submits, ['玉山']), m.submits);
  t.check('server got that text', same(m.server.map(p => p.text), ['玉山']), m.server);
  t.check('page left the question', m.state === 'sent', m.state);
});
addReal('pin', PIN, (t, m) => expectPin(t, m, 0.75, 0.30, 0.12), m => { m.settings.pinAutoClickOption = true; });

// --- runner ---------------------------------------------------------------------
const frameDoc = m => m.ws && [...document.querySelectorAll('iframe')].find(f => f.contentWindow.mock === m).contentDocument;

async function runCase(testCase) {
  const checks = [];
  const t = { check: (label, ok, observed) => checks.push({ label, ok: !!ok, observed: ok ? undefined : JSON.stringify(observed) }) };
  try {
    const m = await openFrame(testCase.configure);
    await testCase.run(t, m);
  } catch (error) {
    checks.push({ label: 'case ran to completion', ok: false, observed: String(error?.stack || error) });
  }
  return { group: testCase.group, name: testCase.name, pass: checks.length > 0 && checks.every(c => c.ok), checks, model: t.model };
}

(async () => {
  const params = new URLSearchParams(location.search);
  const only = params.get('only');
  const selected = CASES.filter(c => (c.group !== 'real' || params.has('real')) && (!only || c.group === only || c.name.includes(only)));
  const results = await Promise.all(selected.map(runCase));   // one iframe each, so they can run side by side
  const passed = results.filter(r => r.pass).length;
  const summary = `${passed === results.length ? 'PASS' : 'FAIL'} ${passed}/${results.length}`;
  document.title = `kAIhoot browser harness — ${summary}`;
  document.getElementById('summary').textContent = summary;
  document.getElementById('summary').className = passed === results.length ? 'pass' : 'fail';
  for (const r of results) {
    const row = document.getElementById('rows').insertRow();
    row.insertCell().textContent = `${r.group} · ${r.name}`;
    const verdict = row.insertCell();
    verdict.textContent = r.pass ? 'pass' : 'FAIL';
    verdict.className = r.pass ? 'pass' : 'fail';
    row.insertCell().innerHTML = r.checks.filter(c => !c.ok).map(c => `${c.label}<br><code></code>`).join('<br>');
    row.querySelectorAll('code').forEach((node, i) => { node.textContent = r.checks.filter(c => !c.ok)[i].observed; });
  }
  window.__results = results;
  fetch('/__results', { method: 'POST', body: JSON.stringify(results) }).catch(() => {});
})();
