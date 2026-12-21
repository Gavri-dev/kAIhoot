import { MIN_TEXT_MATCH_SCORE } from './constants.js';
import { fuzzyScore, normalizeText } from './text.js';

// Answer matching and parsing. Used by the service worker (via imports) and
// mirrored in content-matching.js for the content script context.
function isImagePlaceholder(value) {
  return /^image\s*\d+$/i.test(normalizeText(value));
}

// Single-select can tolerate extra model output. Multi-select cannot.
export function validateAnswerSet(currentChoices, answers, isMultiSelect = false) {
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

export function selectBestChoice(rawAnswer, choices) {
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

  // Always return the best-guess — caller can decide what to do with a low-confidence answer.
  return scored[0]?.choice ?? choices[0];
}

export function parseMultiSelectResponse(raw, choices) {
  const text = String(raw || '');
  const lines = text.split('\n');

  // First preference: per-line option verdicts — tolerant of the shapes models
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
export function parsePinCoordinates(raw) {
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
  // allowing only trailing punctuation — never a pair buried in prose like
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

export function snapSliderValue(value, sliderConfig = {}) {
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
export function extractNumbers(raw) {
  const text = String(raw || '').replace(/(?<=\d),(?=\d)/g, '');
  return (text.match(/-?\d+(?:\.\d+)?/g) || []).map(Number).filter(Number.isFinite);
}

// Strict pass keeps every tile's text (even hyphen/symbol-only tiles); loose pass
// also drops punctuation and model-added separators ("A → B", "A，B"). Greedy
// first, brute force on the small leftovers.
const TILE_NORM_STRICT = s => s.toLowerCase().replace(/\s/g, '');
const TILE_NORM_LOOSE = s => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export function computeTileOrder(answer, tiles) {
  return tileOrderWith(answer, tiles, TILE_NORM_STRICT) || tileOrderWith(answer, tiles, TILE_NORM_LOOSE);
}

function tileOrderWith(answer, tiles, norm) {
  const answerLower = norm(String(answer || ''));
  // Keep each real tile's original index but drop empty/blank tiles — a stray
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
export function parseTileOrder(raw, n) {
  const nums = (String(raw || '').match(/\d+/g) || []).map(Number);
  if (nums.length !== n) return null;
  if (new Set(nums).size !== n || nums.some(x => x < 1 || x > n)) return null;
  return nums.map(x => x - 1);
}
