import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTileOrder, extractNumbers, parseMultiSelectResponse, parsePinCoordinates, parseTileOrder, selectBestChoice, snapSliderValue, validateAnswerSet } from '../scripts/core/matching.js';
import { normalizeText, fuzzyScore } from '../scripts/core/text.js';
import { applyFastMode, DEFAULT_MODEL, DEFAULT_VISION_MODEL, isReasoningModel, isUpdateAvailable, normalizeReasoningEffort, resolveModelSettings, upgradeModelId } from '../scripts/core/constants.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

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

test('upgradeModelId: dead -> default, superseded -> successor, valid kept', () => {
  assert.equal(upgradeModelId('', 'gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(upgradeModelId('gpt-5', 'gpt-6.2-sol'), 'gpt-6.2-sol'); // deprecated
  assert.equal(upgradeModelId('gpt-6.1-sol'), 'gpt-6.2-sol');           // superseded
  assert.equal(upgradeModelId('gpt-6-astra'), 'gpt-6.2-astra');         // superseded
  assert.equal(upgradeModelId('gpt-6-luna'), 'gpt-6-luna');             // still current
  assert.equal(upgradeModelId('GPT-6.1-Sol'), 'gpt-6.2-sol');           // case-insensitive
});

test('applyFastMode toggles service_tier', () => {
  assert.deepEqual(applyFastMode({ model: 'x' }, true), { model: 'x', service_tier: 'priority' });
  assert.deepEqual(applyFastMode({ model: 'x' }, false), { model: 'x' });
});

test('parseTileOrder accepts only a full permutation of 1..n', () => {
  assert.deepEqual(parseTileOrder('2, 4, 1, 3', 4), [1, 3, 0, 2]);
  assert.equal(parseTileOrder('1, 2, 3', 4), null);  // wrong count
  assert.equal(parseTileOrder('1, 2, 5', 3), null);  // out of range
  assert.equal(parseTileOrder('1, 1, 2', 3), null);  // duplicate
});

test('computeTileOrder keeps symbol/hyphen tiles (strict pass)', () => {
  assert.deepEqual(computeTileOrder('a-b', ['a', '-', 'b']), [0, 1, 2]);
  assert.deepEqual(computeTileOrder('C++', ['C', '+', '+']), [0, 1, 2]);
});

test('computeTileOrder falls back to a loose pass for model separators', () => {
  assert.deepEqual(computeTileOrder('A → B', ['A', 'B']), [0, 1]);
});

test('computeTileOrder drops blank tiles but keeps real indices', () => {
  assert.deepEqual(computeTileOrder('ab', ['a', '', 'b']), [0, 2]);
});

test('parseMultiSelectResponse reads markdown / dotted verdicts', () => {
  const choices = ['Alpha', 'Beta', 'Gamma'];
  assert.deepEqual(parseMultiSelectResponse('**1**: YES\n2. no\n3) correct', choices), ['Alpha', 'Gamma']);
});

test('parseMultiSelectResponse throws when every option is NO', () => {
  assert.throws(() => parseMultiSelectResponse('1: NO\n2: NO', ['A', 'B']));
});

test('validateAnswerSet accepts a literal symbol-only choice', () => {
  assert.equal(validateAnswerSet(['+', '−', '×'], ['+']), true);
});

test('fuzzyScore boosts a CJK substring match', () => {
  assert.ok(fuzzyScore('作業系統排程', '作業系統') >= 0.88);
});

// --- fuzzy matching edge cases and content/core mirror parity ---

test('fuzzyScore does not boost a substring buried inside a word', () => {
  // "age" lives inside "stage" but is not a word of "center stage".
  assert.ok(fuzzyScore('center stage', 'age') < 0.85, `got ${fuzzyScore('center stage', 'age')}`);
  assert.ok(fuzzyScore('station master', 'ion') < 0.85, `got ${fuzzyScore('station master', 'ion')}`);
});

test('fuzzyScore still boosts whole-word phrase containment', () => {
  assert.ok(fuzzyScore('second world war', 'world war') >= 0.88);
  assert.ok(fuzzyScore('new york city', 'new york') >= 0.88);
});

test('snapSliderValue rejects non-numeric input instead of coercing to 0', () => {
  assert.throws(() => snapSliderValue(null, { min: 5, max: 20 }), /Invalid slider value/);
  assert.throws(() => snapSliderValue('', { min: 5, max: 20 }), /Invalid slider value/);
  assert.throws(() => snapSliderValue([], { min: 5, max: 20 }), /Invalid slider value/);
  assert.throws(() => snapSliderValue('   ', { min: 5, max: 20 }), /Invalid slider value/);
});

test('snapSliderValue still accepts numeric strings', () => {
  assert.equal(snapSliderValue('15', { min: 10, max: 20 }), 15);
});

// content-matching.js mirrors the core matching logic (content scripts can't
// import ES modules). These guards fail the instant the mirror drifts from core.
const _mirrorDir = dirname(fileURLToPath(import.meta.url));
new Function(readFileSync(join(_mirrorDir, '../scripts/content-matching.js'), 'utf8'))();
const _mirror = globalThis.kAIhootMatching;

function refMatchScore(buttonText, answer) {
  const a = normalizeText(buttonText);
  const b = normalizeText(answer);
  if (!a || !b) return 0;
  if (a === b) return 100;
  return Math.round(fuzzyScore(a, b) * 100);
}

test('content-matching mirror exposes the shared surface', () => {
  assert.equal(typeof _mirror?.validateAnswerSet, 'function');
  assert.equal(typeof _mirror?.matchScore, 'function');
  assert.equal(typeof _mirror?.computeTileOrder, 'function');
});

test('content-matching mirror matches core validateAnswerSet', () => {
  const cases = [
    [['Paris', 'Rome'], ['Paris'], false],
    [['New York', 'Boston'], ['York'], false],
    [['Mercury', 'Venus', 'Mars'], ['Venus', 'Mars'], true],
    [['Mercury', 'Venus', 'Mars'], ['Venus', 'Jupiter'], true],
    [['Center stage', 'Backdrop'], ['age'], false],
    [['+', '−', '×'], ['+'], false],
    [['作業系統排程', '其他'], ['作業系統'], false],
    [[], ['anything'], false],
  ];
  for (const [choices, answers, multi] of cases) {
    assert.equal(
      _mirror.validateAnswerSet(choices, answers, multi),
      validateAnswerSet(choices, answers, multi),
      `drift: ${JSON.stringify([choices, answers, multi])}`
    );
  }
});

test('content-matching mirror matches core matchScore', () => {
  const pairs = [
    ['Silicon', 'silicon'],
    ['New York City', 'new york'],
    ['Center stage', 'age'],
    ['Second World War', 'World War'],
    ['作業系統排程', '作業系統'],
    ['C++', 'C'],
  ];
  for (const [x, y] of pairs) {
    assert.equal(_mirror.matchScore(x, y), refMatchScore(x, y), `drift: "${x}" vs "${y}"`);
  }
});

test('content-matching mirror matches core computeTileOrder', () => {
  const cases = [
    ['newyork', ['new', 'york']],
    ['alphabet', ['pha', 'bet', 'al']],
    ['xyz', ['a', 'b', 'c']],
    ['ab', ['a', '', 'b']],
    ['A → B', ['A', 'B']],
  ];
  for (const [answer, tiles] of cases) {
    assert.deepEqual(
      _mirror.computeTileOrder(answer, tiles),
      computeTileOrder(answer, tiles),
      `drift: ${JSON.stringify([answer, tiles])}`
    );
  }
});

// --- request-path model-id normalization ---

test('resolveModelSettings normalizes stored model ids on the read path', () => {
  // Deprecated stored id -> default: the request path never rides a stale id,
  // even if the startup migration has not run yet.
  assert.equal(resolveModelSettings({ openaiModel: 'gpt-5' }).model, DEFAULT_MODEL);
  assert.equal(resolveModelSettings({ openaiVisionModel: 'gpt-4.1' }).visionModel, DEFAULT_VISION_MODEL);
  // Superseded -> successor.
  assert.equal(resolveModelSettings({ openaiModel: 'gpt-6.1-sol' }).model, 'gpt-6.2-sol');
  // Empty / missing -> defaults.
  assert.equal(resolveModelSettings({}).model, DEFAULT_MODEL);
  assert.equal(resolveModelSettings({}).visionModel, DEFAULT_VISION_MODEL);
  // Current id kept as-is.
  assert.equal(resolveModelSettings({ openaiModel: 'gpt-6-luna' }).model, 'gpt-6-luna');
  // fastMode coerced to a real boolean.
  assert.equal(resolveModelSettings({ fastMode: 1 }).fastMode, true);
  assert.equal(resolveModelSettings({}).fastMode, false);
});

// --- Pack B: symbol matching + robust number extraction ---

test('selectBestChoice matches a symbol-only or symbol-bearing choice literally', () => {
  assert.equal(selectBestChoice('+', ['−', '+', '×']), '+');
  assert.equal(selectBestChoice('C++', ['C', 'C++', 'C#']), 'C++');
  assert.equal(selectBestChoice('C#', ['C', 'C++', 'C#']), 'C#');
});

test('extractNumbers ignores stray dots and thousands separators', () => {
  assert.deepEqual(extractNumbers('It was 1969. Final.'), [1969]);
  assert.deepEqual(extractNumbers('about 12,000 people'), [12000]);
  assert.deepEqual(extractNumbers('between 10 and 20, I pick 15'), [10, 20, 15]);
  assert.deepEqual(extractNumbers('-3.5 degrees'), [-3.5]);
  assert.deepEqual(extractNumbers('no numbers here'), []);
});

test('isUpdateAvailable compares versions across v-prefix and -mobile suffix', () => {
  assert.equal(isUpdateAvailable('3.6.1', 'v3.6.2'), true);
  assert.equal(isUpdateAvailable('3.6.1-mobile', 'v3.6.1'), false);
  assert.equal(isUpdateAvailable('3.6.1', '3.6.1'), false);
  assert.equal(isUpdateAvailable('3.6.1', 'v3.7.0'), true);
  assert.equal(isUpdateAvailable('3.6.2', 'v3.6.1'), false);
  assert.equal(isUpdateAvailable('3.6.0', 'v3.6.10'), true);
  assert.equal(isUpdateAvailable('3.6.1', ''), false);
});
