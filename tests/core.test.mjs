import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeTileOrder, parseMultiSelectResponse, parsePinCoordinates, parseTileOrder, selectBestChoice, snapSliderValue, validateAnswerSet } from '../scripts/core/matching.js';
import { normalizeText, fuzzyScore } from '../scripts/core/text.js';
import { isReasoningModel, normalizeReasoningEffort } from '../scripts/core/constants.js';

// These tests cover the matching behavior that tends to break when prompts,
// selectors, or normalization rules change.

test('normalizeText strips list markers but preserves initials', () => {
  assert.equal(normalizeText('A) Yes'), 'yes');
  assert.equal(normalizeText('1) The answer'), 'the answer');
  assert.equal(normalizeText('• bullet point'), 'bullet point');
  assert.equal(normalizeText('A. Einstein'), 'a einstein');
  assert.equal(normalizeText('B. F. Skinner'), 'b f skinner');
  assert.equal(normalizeText('a) yes indeed'), 'yes indeed');
  assert.equal(normalizeText('1. The answer'), '1 the answer');
});

test('normalizeText handles special characters', () => {
  assert.equal(normalizeText('Rock & Roll'), 'rock and roll');
  assert.equal(normalizeText('"Hello"'), 'hello');
  assert.equal(normalizeText('café'), 'cafe');
});

test('normalizeText folds non-decomposing Latin letters', () => {
  assert.equal(normalizeText('Łódź'), 'lodz');
  assert.equal(normalizeText('Straße'), 'strasse');
  assert.equal(normalizeText('Ørsted'), 'orsted');
});

test('fuzzyScore returns 1 for identical strings', () => {
  assert.equal(fuzzyScore('hello', 'hello'), 1);
});

test('fuzzyScore returns 0 for empty strings', () => {
  assert.equal(fuzzyScore('', 'hello'), 0);
  assert.equal(fuzzyScore('hello', ''), 0);
});

test('fuzzyScore gives high score for substring containment', () => {
  const score = fuzzyScore('new york city', 'new york');
  assert.ok(score >= 0.88, `Expected >= 0.88, got ${score}`);
});

test('validateAnswerSet accepts single correct answer', () => {
  assert.equal(validateAnswerSet(['Paris', 'Rome'], ['Paris'], false), true);
});

test('validateAnswerSet accepts substring match for single-select', () => {
  assert.equal(validateAnswerSet(['New York', 'Boston'], ['York'], false), true);
});

test('validateAnswerSet accepts when AI returns multiple for single-select if at least one matches', () => {
  assert.equal(validateAnswerSet(['Paris', 'Rome'], ['Paris', 'Rome'], false), true);
});

test('validateAnswerSet requires all multi-select answers to match', () => {
  assert.equal(validateAnswerSet(['Mercury', 'Venus', 'Mars'], ['Venus', 'Mars'], true), true);
  assert.equal(validateAnswerSet(['Mercury', 'Venus', 'Mars'], ['Venus', 'Jupiter'], true), false);
});

test('selectBestChoice prefers exact normalized match', () => {
  assert.equal(selectBestChoice('new york', ['Paris', 'New York', 'Berlin']), 'New York');
});

test('selectBestChoice falls back to substring match', () => {
  assert.equal(selectBestChoice('York', ['New York', 'Newark', 'Boston']), 'New York');
});

test('selectBestChoice returns best-guess on ambiguous input', () => {
  const result = selectBestChoice('new', ['New York', 'New Jersey']);
  assert.ok(result === 'New York' || result === 'New Jersey');
});

test('parseMultiSelectResponse parses YES lines', () => {
  assert.deepEqual(parseMultiSelectResponse('1:YES\n2:NO\n3:YES', ['A', 'B', 'C']), ['A', 'C']);
});

test('parseMultiSelectResponse handles numeric fallback', () => {
  assert.deepEqual(parseMultiSelectResponse('1, 3', ['A', 'B', 'C']), ['A', 'C']);
});

test('parseMultiSelectResponse extracts numbers from prose', () => {
  assert.deepEqual(parseMultiSelectResponse("I'd pick 1 and 3", ['A', 'B', 'C']), ['A', 'C']);
});

test('parseMultiSelectResponse throws on unparseable response', () => {
  assert.throws(() => parseMultiSelectResponse('I think A and C', ['A', 'B', 'C']));
});

test('parseMultiSelectResponse drops explicitly rejected options in prose', () => {
  assert.deepEqual(parseMultiSelectResponse('1 and 2 are plausible but 2 is wrong, so 1', ['A', 'B', 'C']), ['A']);
});

test('parseMultiSelectResponse ignores meta-counts like "4 options"', () => {
  assert.deepEqual(parseMultiSelectResponse('There are 4 options; the answer is 2', ['A', 'B', 'C', 'D']), ['B']);
});

test('parseMultiSelectResponse handles "not N" negation', () => {
  assert.deepEqual(parseMultiSelectResponse('Pick 1 and 3, not 2', ['A', 'B', 'C']), ['A', 'C']);
});

test('parsePinCoordinates parses final-line coordinates', () => {
  assert.deepEqual(parsePinCoordinates('reasoning\n50.5,40'), { x: 50.5, y: 40 });
});

test('parsePinCoordinates clamps near-edge values', () => {
  assert.deepEqual(parsePinCoordinates('coords: 100.5,40'), { x: 100, y: 40 });
});

test('parsePinCoordinates throws on missing coordinates', () => {
  assert.throws(() => parsePinCoordinates('50.5 40'), /Could not parse/);
});

test('parsePinCoordinates clamps moderate overshoot instead of throwing', () => {
  assert.deepEqual(parsePinCoordinates('reasoning\n120,50'), { x: 100, y: 50 });
});

test('parsePinCoordinates throws on wildly out-of-range values', () => {
  assert.throws(() => parsePinCoordinates('reasoning\n500,50'), /out of range/);
});

test('parsePinCoordinates finds coordinates in last few lines', () => {
  assert.deepEqual(parsePinCoordinates('step 1\nstep 2\n75.3,22.1\nDone.'), { x: 75.3, y: 22.1 });
});

test('parsePinCoordinates ignores prose numbers that are not a coordinate', () => {
  assert.throws(() => parsePinCoordinates('The pin is near the top.\nConfidence 90, 80 percent sure'), /Could not parse/);
});

test('parsePinCoordinates reads coordinates at the end of the final line', () => {
  assert.deepEqual(parsePinCoordinates('Reasoning...\nFinal answer: 65.0,40.0'), { x: 65, y: 40 });
});

test('snapSliderValue honors min-offset snapping', () => {
  assert.equal(snapSliderValue(14, { min: 10, max: 20, step: 3 }), 13);
  assert.equal(snapSliderValue(20, { min: 10, max: 20, step: 3 }), 19);
});

test('snapSliderValue clamps to range', () => {
  assert.equal(snapSliderValue(5, { min: 10, max: 20, step: 1 }), 10);
  assert.equal(snapSliderValue(25, { min: 10, max: 20, step: 1 }), 20);
});

test('snapSliderValue works without step', () => {
  assert.equal(snapSliderValue(15, { min: 10, max: 20 }), 15);
});

test('snapSliderValue handles negative ranges', () => {
  assert.equal(snapSliderValue(-7, { min: -10, max: 10, step: 5 }), -5);
  assert.equal(snapSliderValue(-15, { min: -10, max: 10, step: 5 }), -10);
});

test('computeTileOrder handles greedy case', () => {
  assert.deepEqual(computeTileOrder('newyork', ['new', 'york']), [0, 1]);
});

test('computeTileOrder handles permutation case', () => {
  assert.deepEqual(computeTileOrder('alphabet', ['pha', 'bet', 'al']), [2, 0, 1]);
});

test('computeTileOrder returns null when no valid order exists', () => {
  assert.equal(computeTileOrder('xyz', ['a', 'b', 'c']), null);
});

test('computeTileOrder excludes empty/blank tiles from the order', () => {
  assert.deepEqual(computeTileOrder('newyork', ['new', 'york', '']), [0, 1]);
  assert.deepEqual(computeTileOrder('newyork', ['new', '', 'york']), [0, 2]);
});

// Model capability gate (replaces the old /^gpt-5/ string check). Reasoning
// models reject temperature; classic GPT-4.x / GPT-3.5 models require it.
test('isReasoningModel: gpt-5/gpt-6/o-series and newer are reasoning models', () => {
  assert.equal(isReasoningModel('gpt-6-luna'), true);
  assert.equal(isReasoningModel('gpt-6.1-terra'), true);
  assert.equal(isReasoningModel('gpt-6.1-sol'), true);
  assert.equal(isReasoningModel('gpt-6-astra'), true);
  assert.equal(isReasoningModel('gpt-5-mini'), true);
  assert.equal(isReasoningModel('gpt-5.4'), true);
  assert.equal(isReasoningModel('o3'), true);
});

test('isReasoningModel: gpt-4.x / gpt-4o / gpt-3.5 are classic (non-reasoning)', () => {
  assert.equal(isReasoningModel('gpt-4.1'), false);
  assert.equal(isReasoningModel('gpt-4.1-mini'), false);
  assert.equal(isReasoningModel('gpt-4o'), false);
  assert.equal(isReasoningModel('gpt-4-turbo'), false);
  assert.equal(isReasoningModel('gpt-3.5-turbo'), false);
});

test('isReasoningModel: empty/unknown ids default to reasoning (modern behavior)', () => {
  assert.equal(isReasoningModel(''), true);
  assert.equal(isReasoningModel(null), true);
  assert.equal(isReasoningModel('gpt-7-experimental'), true);
});

test('normalizeReasoningEffort: clamps minimal to low for non-gpt5 reasoning models', () => {
  assert.equal(normalizeReasoningEffort('gpt-6-luna', 'minimal'), 'low');
  assert.equal(normalizeReasoningEffort('gpt-6-astra', 'minimal'), 'low');
  assert.equal(normalizeReasoningEffort('gpt-6.1-sol', 'minimal'), 'low');
});

test('normalizeReasoningEffort: keeps minimal for the gpt-5 family', () => {
  assert.equal(normalizeReasoningEffort('gpt-5-mini', 'minimal'), 'minimal');
  assert.equal(normalizeReasoningEffort('gpt-5', 'minimal'), 'minimal');
});

test('normalizeReasoningEffort: passes non-minimal efforts through unchanged', () => {
  assert.equal(normalizeReasoningEffort('gpt-6-luna', 'low'), 'low');
  assert.equal(normalizeReasoningEffort('gpt-6-astra', 'medium'), 'medium');
  assert.equal(normalizeReasoningEffort('gpt-6.1-terra', 'high'), 'high');
});

// --- Jumble: the model answers with tile numbers; free text is only a fallback ---

const SENTENCE_TILES = [
  '保留 list 大小允許的最佳候選並繼續',
  '資訊 bit 讓每條現有路徑分成兩個候選',
  '全程處理完，再用 CRC 協助挑選候選',
  '計算各候選的 likelihood'
];

test('computeTileOrder maps sentence tiles joined by separators the tiles do not contain', () => {
  const [a, b, c, d] = SENTENCE_TILES;
  for (const sep of [' → ', ' -> ', '，', '、', ' / ', '\n', ' | ']) {
    assert.deepEqual(computeTileOrder([b, d, a, c].join(sep), SENTENCE_TILES), [1, 3, 0, 2], `separator ${JSON.stringify(sep)}`);
  }
  assert.deepEqual(computeTileOrder(`1. ${b}`, [b]), null, 'extra words are still rejected');
});

test('computeTileOrder still solves letter and syllable tiles', () => {
  assert.deepEqual(computeTileOrder('KAHOOT', ['O', 'K', 'T', 'A', 'H', 'O']), [1, 3, 4, 0, 5, 2]);
  assert.deepEqual(computeTileOrder('New-York City', ['city', 'york', 'new']), [2, 1, 0]);
});

test('computeTileOrder never drops a symbol-only tile to make the rest fit', () => {
  assert.deepEqual(computeTileOrder('c ? x', ['x', '?', 'c']), [2, 1, 0]);
  assert.equal(computeTileOrder('c → x', ['x', '?', 'c']), null);
});

test('parseTileOrder accepts only a full permutation of 1..n', () => {
  assert.deepEqual(parseTileOrder('2,4,1,3', 4), [1, 3, 0, 2]);
  assert.deepEqual(parseTileOrder('2 → 4 → 1 → 3', 4), [1, 3, 0, 2]);
  assert.deepEqual(parseTileOrder('Order: 2, 4, 1, 3.', 4), [1, 3, 0, 2]);
  assert.equal(parseTileOrder('2,4,1', 4), null);
  assert.equal(parseTileOrder('2,2,1,3', 4), null);
  assert.equal(parseTileOrder('0,1,2,3', 4), null);
  assert.equal(parseTileOrder('1,2,3,5', 4), null);
  assert.equal(parseTileOrder('', 4), null);
});

test('validateAnswerSet accepts symbol-only and symbol-distinguished choices', () => {
  assert.equal(validateAnswerSet(['+', '-', '×', '÷'], ['×'], false), true);
  assert.equal(validateAnswerSet(['≥', '≤'], ['≥', '≤'], true), true);
  assert.equal(validateAnswerSet(['C', 'C++', 'C#'], ['C#'], false), true);
  assert.equal(validateAnswerSet(['+', '-'], ['*'], false), false);
});

// content-matching.js and injected.js carry classic-script copies of the core logic.
await import('../scripts/content-matching.js');
const contentMatching = globalThis.kAIhootMatching;
const injectedSource = readFileSync(new URL('../scripts/injected.js', import.meta.url), 'utf8');
const tileOrderStart = injectedSource.indexOf('  function computeTileOrder(');
const tileOrderEnd = injectedSource.indexOf('  // Type open-ended answers');
assert.ok(tileOrderStart >= 0 && tileOrderEnd > tileOrderStart, 'computeTileOrder markers not found in scripts/injected.js');
// Test-only: injected.js is a classic page script and cannot be imported, so its copy is evaluated here.
const injectedTileOrder = new Function(`${injectedSource.slice(tileOrderStart, tileOrderEnd)}\nreturn computeTileOrder;`)();

// An answer rebuilt from the tiles (what answerJumbleQuestion returns) must map back
// to the full order whatever the tiles are made of. All three copies, exact orders.
test('computeTileOrder maps a rebuilt answer back even with hyphen-only or symbol-only tiles', () => {
  const cases = [
    ['- 5', ['-', '5'], [0, 1]],
    ['-5', ['-', '5'], [0, 1]],
    ['x - y = 3', ['=', 'x', '3', '-', 'y'], [1, 3, 4, 0, 2]],
    ['— – -', ['-', '—', '–'], [1, 2, 0]],
    ['new - york', ['york', '-', 'new'], [2, 1, 0]],
    // hyphens the tiles do not have are still tolerated (loose pass)
    ['new-york', ['york', 'new'], [1, 0]]
  ];
  for (const [answer, tiles, expected] of cases) {
    for (const [name, fn] of [['core', computeTileOrder], ['content-matching', contentMatching.computeTileOrder], ['injected', injectedTileOrder]]) {
      assert.deepEqual(fn(answer, tiles), expected, `${name}: ${JSON.stringify(answer)}`);
    }
    // any order of these tiles, rebuilt the way answerJumbleQuestion does it, round-trips
    const reversed = tiles.map((_, i) => tiles.length - 1 - i);
    assert.deepEqual(computeTileOrder(reversed.map(i => tiles[i]).join(' '), tiles), reversed, `round trip: ${JSON.stringify(tiles)}`);
  }
});

test('the three computeTileOrder copies agree', () => {
  const cases = [
    [[SENTENCE_TILES[1], SENTENCE_TILES[3], SENTENCE_TILES[0], SENTENCE_TILES[2]].join(' → '), SENTENCE_TILES],
    ['KAHOOT', ['O', 'K', 'T', 'A', 'H', 'O']],
    ['alphabet', ['pha', 'bet', 'al']],
    ['newyork', ['new', '', 'york']],
    ['c ? x', ['x', '?', 'c']],
    ['c → x', ['x', '?', 'c']],
    ['xyz', ['a', 'b', 'c']]
  ];
  for (const [answer, tiles] of cases) {
    const expected = computeTileOrder(answer, tiles);
    assert.deepEqual(contentMatching.computeTileOrder(answer, tiles), expected, `content-matching: ${answer}`);
    assert.deepEqual(injectedTileOrder(answer, tiles), expected, `injected: ${answer}`);
  }
});

test('content-matching validateAnswerSet agrees with core on symbol choices', () => {
  for (const [choices, answers] of [[['+', '-', '×', '÷'], ['×']], [['C', 'C++', 'C#'], ['C#']], [['+', '-'], ['*']], [['是', '否'], ['是']]]) {
    assert.equal(contentMatching.validateAnswerSet(choices, answers, false), validateAnswerSet(choices, answers, false));
  }
});

// --- Model reply shapes, through the real openai.js with a stubbed API ---

globalThis.chrome = {
  storage: {
    local: { get: async () => ({ openaiApiKey: 'test-key' }) },
    sync: { get: async () => ({}), remove: async () => {} }
  }
};
const { answerJumbleQuestion, answerQuestion } = await import('../scripts/openai.js');

// Each queued string is the model's next reply; returns the request bodies it was sent.
function stubOpenAI(...replies) {
  const bodies = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ choices: [{ message: { content: replies.shift() ?? '' } }] }) };
  };
  return bodies;
}

test('answerQuestion maps the usual numeric reply shapes to the choice text', async () => {
  const choices = ['台北', '新台北市', '台北市', '北市'];
  for (const reply of ['2', '2)', ' 2 ', 'Answer: 2', '2. 新台北市', '**2**']) {
    const bodies = stubOpenAI(reply);
    assert.equal(await answerQuestion('q', choices), '新台北市', `reply ${JSON.stringify(reply)}`);
    assert.equal(bodies.length, 1, 'no second API call');
  }
});

test('answerQuestion falls back to a text reply when the number is missing or out of range', async () => {
  const choices = ['是', '否'];
  for (const reply of ['否', '7', '0', '']) {
    const bodies = stubOpenAI(reply, '否');
    assert.equal(await answerQuestion('q', choices), '否', `reply ${JSON.stringify(reply)}`);
    assert.equal(bodies.length, 2, 'one text-fallback call');
  }
});

test('answerJumbleQuestion asks for numbers and rebuilds the answer from the tiles', async () => {
  const bodies = stubOpenAI('2,4,1,3');
  const answer = await answerJumbleQuestion('排序', SENTENCE_TILES);
  assert.match(bodies[0].messages[1].content, /1\) 保留 list[\s\S]*4\) 計算各候選的 likelihood/);
  assert.deepEqual(computeTileOrder(answer, SENTENCE_TILES), [1, 3, 0, 2]);
  // The page and the WebSocket list the same tiles in different orders.
  assert.deepEqual(computeTileOrder(answer, [...SENTENCE_TILES].reverse()), [2, 0, 3, 1]);
});

test('answerJumbleQuestion: an order over symbol tiles maps back to that same order', async () => {
  const tiles = ['=', 'x', '3', '-', 'y'];
  stubOpenAI('2,4,5,1,3');
  const answer = await answerJumbleQuestion('排出算式', tiles);
  assert.equal(answer, 'x - y = 3');
  assert.deepEqual(computeTileOrder(answer, tiles), [1, 3, 4, 0, 2]);
});

test('answerJumbleQuestion accepts a reply that echoes the tile texts instead of numbers', async () => {
  stubOpenAI([SENTENCE_TILES[1], SENTENCE_TILES[3], SENTENCE_TILES[0], SENTENCE_TILES[2]].join(' → '));
  assert.deepEqual(computeTileOrder(await answerJumbleQuestion('排序', SENTENCE_TILES), SENTENCE_TILES), [1, 3, 0, 2]);
});

test('answerJumbleQuestion rejects a reply that is not a full tile order', async () => {
  for (const reply of ['2,4,1', '資訊 bit → 計算', '']) {
    stubOpenAI(reply);
    await assert.rejects(answerJumbleQuestion('排序', SENTENCE_TILES), /Could not parse jumble order/);
  }
});
