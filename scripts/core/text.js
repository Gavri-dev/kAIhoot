// Shared text helpers. Keep in sync with the copy in content-matching.js.

// Latin letters with no canonical NFKD decomposition, so stripping combining
// marks won't ASCII-fold them. Map them explicitly (e.g. "Łódź" -> "lodz").
const LATIN_FOLD = {
  'ł': 'l', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'ß': 'ss', 'ı': 'i',
  'æ': 'ae', 'œ': 'oe', 'þ': 'th', 'ħ': 'h', 'ŋ': 'n', 'ŧ': 't', 'ĸ': 'k'
};

export function normalizeText(value) {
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

export function shortText(value, max = 60) {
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

export function fuzzyScore(a, b) {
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
