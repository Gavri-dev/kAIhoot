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

    // A literal choice match is never stale — check before normalizing, which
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
