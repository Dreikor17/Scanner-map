'use strict';

// Words Whisper keeps getting wrong on scanner audio. They are put right as
// soon as a call's text comes back, so the map, the search, the Live Feed and
// the AI (address, category, summary) all see what was said.
//
// To add one: put the word Whisper writes (lower case) and the word that was
// said in WORD_FIXES. Whole words only; upper and lower case do not matter.
// The fix starts with a capital letter only where a sentence starts.
const WORD_FIXES = {
  // "Check person", "check the welfare", "welfare check": Whisper writes the
  // country.
  czech: 'check',
  czechs: 'checks',
};

// Left as they are when the next words match.
const KEEP_BEFORE = {
  czech: /^\s+republic\b/i,
};

const pattern = new RegExp(`\\b(${Object.keys(WORD_FIXES).join('|')})\\b`, 'gi');

function fixHeardWords(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(pattern, (word, _same, offset, whole) => {
    const key = word.toLowerCase();
    const keep = KEEP_BEFORE[key];
    if (keep && keep.test(whole.slice(offset + word.length))) return word;
    const right = WORD_FIXES[key];
    if (word.length > 1 && word === word.toUpperCase()) return right.toUpperCase();
    // At the start, or after a full stop and space; an opening quote may come between.
    const startsSentence = /(^\s*|[.!?]["')]?\s+)["'(]?$/.test(whole.slice(0, offset));
    return startsSentence ? right.charAt(0).toUpperCase() + right.slice(1) : right;
  });
}

module.exports = { fixHeardWords };
