'use strict';

/**
 * Unit names in transcripts ("Engine 9", "Medic 3-6", "five fives en route").
 *
 * A dispatch page names the units it sends. When one of them answers on the
 * radio it rarely repeats the address, but it does say its number. These
 * helpers read both sides so the answer can be tied to the page
 * (src/incidents.js). Speech-to-text is rough with numbers, so the reading is
 * forgiving and the matching is strict: no match is better than a wrong one.
 */

// Words that name a kind of unit, and the kind they stand for.
const TYPES = {
  engine: 'engine', engines: 'engine',
  medic: 'medic', medics: 'medic', med: 'medic', ambulance: 'medic', ambo: 'medic',
  ladder: 'ladder', truck: 'ladder', tower: 'ladder', quint: 'ladder',
  rescue: 'rescue', squad: 'squad', tender: 'tender', tanker: 'tender',
  brush: 'brush', battalion: 'chief', chief: 'chief', car: 'chief', utility: 'utility',
};

const WORD_NUMBERS = {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

// A unit saying where it is in its run.
const STATUS = /\b(en ?route|in ?route|responding|on (the )?(way|scene|location)|arriv\w+|transport\w*|returning|in quarters|available|clear(ed)?)\b/i;

/**
 * The text as tokens: { word } or { num, digits } where digits is how many
 * single digits were said ("3-6" and "three six" are 36 with digits 2).
 * Radio codes ("10-4") and long numbers (times, addresses) are dropped.
 */
function tokens(text) {
  const raw = String(text || '').toLowerCase().match(/[a-z']+|\d+(?:-\d+)*/g) || [];
  const out = [];
  for (const piece of raw) {
    if (/^\d/.test(piece)) {
      const parts = piece.split('-');
      if (parts.length > 1) {
        // "3-6" is thirty-six; "10-4" is a radio code, not a unit.
        if (parts.every((p) => p.length === 1)) out.push({ num: Number(parts.join('')), digits: parts.length });
        else out.push({ skip: true });
      } else if (piece.length <= 3) {
        out.push({ num: Number(piece), digits: piece.length === 1 ? 1 : 0 });
      } else {
        out.push({ skip: true });
      }
      continue;
    }
    // "fives" in "five fives" is a five.
    const word = piece.replace(/'s$/, '');
    const single = Object.prototype.hasOwnProperty.call(WORD_NUMBERS, word) ? word
      : (word.endsWith('s') && Object.prototype.hasOwnProperty.call(WORD_NUMBERS, word.slice(0, -1)) ? word.slice(0, -1) : null);
    if (single) {
      const value = WORD_NUMBERS[single];
      out.push({ num: value, digits: value < 10 ? 1 : 0, tens: value >= 20 });
    } else {
      out.push({ word });
    }
  }
  // Join numbers said digit by digit ("three six", "5 5") and "twenty four".
  const joined = [];
  for (const tok of out) {
    const prev = joined[joined.length - 1];
    if (tok.num !== undefined && prev && prev.num !== undefined) {
      if (prev.tens && tok.digits === 1 && tok.num > 0) {
        joined[joined.length - 1] = { num: prev.num + tok.num, digits: 0 };
        continue;
      }
      if (prev.digits >= 1 && tok.digits === 1 && prev.digits < 3) {
        joined[joined.length - 1] = { num: prev.num * 10 + tok.num, digits: prev.digits + 1 };
        continue;
      }
    }
    joined.push({ ...tok });
  }
  return joined;
}

/**
 * What a transcript says about units.
 * Returns { units: [{ type, num }], numbers: [n], status: bool }.
 * units: a kind of unit followed by its number; numbers: every small number said.
 */
function read(text) {
  const toks = tokens(text);
  const units = [];
  const numbers = [];
  for (let i = 0; i < toks.length; i += 1) {
    const tok = toks[i];
    if (tok.num === undefined || tok.num <= 0 || tok.num > 999) continue;
    if (!numbers.includes(tok.num)) numbers.push(tok.num);
    const before = toks[i - 1];
    const type = before && before.word ? TYPES[before.word] : null;
    if (type && !units.some((u) => u.type === type && u.num === tok.num)) units.push({ type, num: tok.num });
  }
  return { units, numbers, status: STATUS.test(String(text || '')) };
}

/** The number in a radio's name ("M24", "ENG9b" -> 24, 9), or null. */
function aliasNumber(alias) {
  const found = String(alias || '').match(/[A-Za-z](\d{1,3})(?!\d)/);
  return found ? Number(found[1]) : null;
}

/**
 * Does a radio call answer for one of the units a page sent?
 * paged: [{ type, num }] from the page; said: read(call text); alias: the radio's name.
 * Returns 'named' (kind and number both said), 'number' (the number, backed by
 * a status word or the radio's name) or null.
 */
function answers(paged, said, alias) {
  if (!paged || !paged.length) return null;
  if (said.units.some((u) => paged.some((p) => p.type === u.type && p.num === u.num))) return 'named';
  const radioNum = aliasNumber(alias);
  for (const p of paged) {
    if (!said.numbers.includes(p.num)) continue;
    // "Engine 10" does not answer for Medic 10 (a kind that matched returned above).
    if (said.units.some((u) => u.num === p.num)) continue;
    if (said.status || radioNum === p.num) return 'number';
  }
  return null;
}

module.exports = { read, answers, aliasNumber, tokens };
