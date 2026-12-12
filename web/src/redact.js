// SIN (Social Insurance Number) detection and redaction.
//
// Runs entirely in the browser. Text is redacted BEFORE it is sent to the
// Claude API, and every value Claude returns is scrubbed again before it is
// shown, saved or exported.

export const SIN_MASK = '[SIN REDACTED]';

// 9 digits, optionally grouped 3-3-3 with spaces, hyphens or dots.
// Up to three separator characters are allowed between groups because text
// pulled from PDFs often has extra spaces between pieces.
const SIN_PATTERN = /(?<![\d$.,])(\d{3})[ \-.\u00a0]{0,3}(\d{3})[ \-.\u00a0]{0,3}(\d{3})(?![\d,]|\.\d)/g;

// Labels that mean "the next 9-digit number is a SIN" (English + French).
const SIN_LABEL = /(social\s+insurance(\s+(number|no\.?|#))?|\bS\.?I\.?N\.?\b|num[ée]ro\s+d['’]assurance\s+sociale|\bN\.?A\.?S\.?\b)/gi;

/** Luhn checksum, which every valid SIN passes. */
export function luhnValid(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * A 9-digit number that passes Luhn and does not start with 0 or 8 is
 * treated as a SIN. (0 is unassigned; 8 is used for business numbers.)
 */
export function looksLikeSin(digits) {
  return digits.length === 9 && digits[0] !== '0' && digits[0] !== '8' && luhnValid(digits);
}

/**
 * Find SIN-like numbers in text.
 * @returns {{start:number,end:number}[]} character spans
 */
export function findSins(text) {
  if (!text) return [];
  const labelEnds = [];
  for (const m of text.matchAll(SIN_LABEL)) labelEnds.push(m.index + m[0].length);

  const spans = [];
  for (const m of text.matchAll(SIN_PATTERN)) {
    const digits = m[1] + m[2] + m[3];
    // Right after a SIN label, any 9-digit number counts, even one that fails
    // Luhn (it could be mistyped, or the OCR could be off).
    const nearLabel = labelEnds.some((end) => m.index >= end && m.index - end <= 40);
    if (nearLabel || looksLikeSin(digits)) {
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return spans;
}

/**
 * Replace every SIN-like number in the text with SIN_MASK.
 * @returns {{text:string,count:number,spans:{start:number,end:number}[]}}
 */
export function redactSins(text) {
  const spans = findSins(text);
  if (!spans.length) return { text: text ?? '', count: 0, spans };
  let out = '';
  let last = 0;
  for (const s of spans) {
    out += text.slice(last, s.start) + SIN_MASK;
    last = s.end;
  }
  out += text.slice(last);
  return { text: out, count: spans.length, spans };
}

/**
 * Walk any JSON-like value and redact SINs in every string inside it.
 * Returns a new value plus how many were found.
 */
export function scrubDeep(value) {
  let count = 0;
  const walk = (v) => {
    if (typeof v === 'string') {
      const r = redactSins(v);
      count += r.count;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(v)) o[k] = walk(val);
      return o;
    }
    return v;
  };
  return { value: walk(value), count };
}
