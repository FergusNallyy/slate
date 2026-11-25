/**
 * Ids and fractional indexing.
 *
 * Fractional indices let a shape be re-ordered by rewriting one string rather
 * than renumbering its siblings, which matters when z-order changes inside a
 * 20k-shape board.
 *
 * KEY FORMAT (document format v2)
 * -------------------------------
 * A key is an INTEGER PART followed by an optional FRACTIONAL PART, both in
 * base 62 using ASCII-ordered digits (0-9, A-Z, a-z), so plain JS string
 * comparison orders keys correctly.
 *
 * The first character of the integer part encodes its total length:
 *   'a'..'z'  -> non-negative integers, length 2..27   ('a' = 2 chars, 'z' = 27)
 *   'A'..'Z'  -> negative integers, length 27..2       ('Z' = 2 chars, 'A' = 27)
 * Because every longer integer has a head that sorts further from 'a'/'Z' in
 * the right direction, 'b00' > 'az' and 'Y00' < 'Zz' under string comparison.
 * Appending increments the integer (carrying into a longer one when it
 * overflows) and prepending decrements it, so both stay a handful of
 * characters for millions of items. Inserting between two keys appends digits
 * to a fractional part, which grows only when a gap is repeatedly halved.
 *
 * The fractional part never ends in '0' (that would make two spellings of the
 * same number). The integer 'A' + 26 zeros is reserved and invalid: nothing
 * can sort before it.
 *
 * Keys written by document format v1 (the old "ALPHABET midpoint" scheme) are
 * NOT in general valid here. io/format.ts migrates them on load; in-memory
 * tests and tools may still hand us a legacy key, in which case we fall back to
 * the legacy algorithm so ordering stays correct (see `legacyIndexBetween`).
 */

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

let counter = 0;

/** Short, sortable-enough, collision-resistant id. */
export function nanoid(prefix = ''): string {
  counter = (counter + 1) % 0xffff;
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 8);
  const c = counter.toString(36).padStart(3, '0');
  return `${prefix}${t}${r}${c}`;
}

export const createShapeId = (): string => nanoid('s_');
export const createPageId = (): string => nanoid('p_');
export const createBoardId = (): string => nanoid('b_');

// ---------------------------------------------------------------------------
// New scheme
// ---------------------------------------------------------------------------

const BASE = ALPHABET.length; // 62
const SMALLEST_INTEGER = 'A' + '0'.repeat(26);

const digitValue = (c: string): number => ALPHABET.indexOf(c);

/** Total length of the integer part given its head character, or 0 if invalid. */
function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2;
  if (head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2;
  return 0;
}

function allDigits(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) if (digitValue(s[i] as string) < 0) return false;
  return true;
}

/** True when `key` is a well-formed key of the current (v2) scheme. */
export function isValidIndex(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0) return false;
  const n = integerLength(key[0] as string);
  if (n === 0 || key.length < n) return false;
  if (key === SMALLEST_INTEGER) return false;
  const intPart = key.slice(0, n);
  const frac = key.slice(n);
  if (!allDigits(intPart.slice(1)) || !allDigits(frac)) return false;
  if (frac.endsWith('0')) return false;
  return true;
}

function intOf(key: string): string {
  return key.slice(0, integerLength(key[0] as string));
}

/**
 * Midpoint of two fractional parts (`a` < `b`, `b` null = open end), neither
 * ending in '0'. Returns a fractional string strictly between them.
 */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while (n < b.length && (a[n] ?? '0') === b[n]) n += 1;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a.length > 0 ? digitValue(a[0] as string) : 0;
  const digitB = b !== null && b.length > 0 ? digitValue(b[0] as string) : BASE;
  if (digitB - digitA > 1) {
    return ALPHABET[Math.round(0.5 * (digitA + digitB))] as string;
  }
  // Adjacent digits: either b has more digits (its first digit alone is a
  // valid midpoint), or we keep a's digit and descend below it.
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return (ALPHABET[digitA] as string) + midpoint(a.slice(1), null);
}

function incrementInteger(x: string): string | null {
  const head = x[0] as string;
  const digs = x.slice(1).split('');
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i -= 1) {
    const d = digitValue(digs[i] as string) + 1;
    if (d === BASE) digs[i] = '0';
    else {
      digs[i] = ALPHABET[d] as string;
      carry = false;
    }
  }
  if (carry) {
    if (head === 'Z') return 'a0';
    if (head === 'z') return null;
    const h = String.fromCharCode(head.charCodeAt(0) + 1);
    if (h > 'a') digs.push('0');
    else digs.pop();
    return h + digs.join('');
  }
  return head + digs.join('');
}

function decrementInteger(x: string): string | null {
  const head = x[0] as string;
  const digs = x.slice(1).split('');
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i -= 1) {
    const d = digitValue(digs[i] as string) - 1;
    if (d === -1) digs[i] = ALPHABET[BASE - 1] as string;
    else {
      digs[i] = ALPHABET[d] as string;
      borrow = false;
    }
  }
  if (borrow) {
    if (head === 'a') return 'Zz';
    if (head === 'A') return null;
    const h = String.fromCharCode(head.charCodeAt(0) - 1);
    if (h < 'Z') digs.push('z');
    else digs.pop();
    return h + digs.join('');
  }
  return head + digs.join('');
}

/** Both inputs must already be valid (or null) and a < b when both present. */
function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) {
    throw new Error(`indexBetween: "${a}" is not before "${b}"`);
  }
  if (a === null) {
    if (b === null) return 'a0';
    const ib = intOf(b);
    const fb = b.slice(ib.length);
    if (ib === SMALLEST_INTEGER) return ib + midpoint('', fb);
    if (ib < b) return ib;
    const res = decrementInteger(ib);
    if (res === null) throw new Error('indexBetween: cannot decrement any further');
    return res;
  }
  if (b === null) {
    const ia = intOf(a);
    const fa = a.slice(ia.length);
    const i = incrementInteger(ia);
    return i === null ? ia + midpoint(fa, null) : i;
  }
  const ia = intOf(a);
  const fa = a.slice(ia.length);
  const ib = intOf(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb);
  const i = incrementInteger(ia);
  if (i === null) throw new Error('indexBetween: cannot increment any further');
  if (i < b) return i;
  return ia + midpoint(fa, null);
}

/**
 * A string that sorts strictly between `a` and `b`.
 * Pass null (or '') for an open end: indexBetween(null, first) prepends.
 * Throws when a >= b.
 */
export function indexBetween(a: string | null, b: string | null): string {
  const lo = a === '' ? null : a;
  const hi = b === '' ? null : b;
  if (lo !== null && hi !== null && lo >= hi) {
    throw new Error(`indexBetween: "${lo}" is not before "${hi}"`);
  }
  if ((lo !== null && !isValidIndex(lo)) || (hi !== null && !isValidIndex(hi))) {
    return legacyIndexBetween(lo, hi);
  }
  return keyBetween(lo, hi);
}

/**
 * `n` evenly spread keys strictly between `a` and `b` (either may be null),
 * in ascending order. Appending/prepending n keys is O(n) and compact.
 */
export function generateNIndicesBetween(a: string | null, b: string | null, n: number): string[] {
  const lo = a === '' ? null : a;
  const hi = b === '' ? null : b;
  if (n <= 0) return [];
  if (lo !== null && hi !== null && lo >= hi) {
    throw new Error(`indexBetween: "${lo}" is not before "${hi}"`);
  }
  if ((lo !== null && !isValidIndex(lo)) || (hi !== null && !isValidIndex(hi))) {
    // Legacy neighbours: chain the fallback, preserving order.
    const out: string[] = [];
    if (hi === null) {
      let prev = lo;
      for (let k = 0; k < n; k += 1) {
        prev = legacyIndexBetween(prev, null);
        out.push(prev);
      }
      return out;
    }
    let cur: string = hi;
    for (let k = 0; k < n; k += 1) {
      cur = legacyIndexBetween(lo, cur);
      out.push(cur);
    }
    return out.reverse();
  }
  return nKeys(lo, hi, n);
}

function nKeys(a: string | null, b: string | null, n: number): string[] {
  if (n <= 0) return [];
  if (n === 1) return [keyBetween(a, b)];
  if (b === null) {
    let c = keyBetween(a, b);
    const out = [c];
    for (let i = 0; i < n - 1; i += 1) {
      c = keyBetween(c, b);
      out.push(c);
    }
    return out;
  }
  if (a === null) {
    let c = keyBetween(a, b);
    const out = [c];
    for (let i = 0; i < n - 1; i += 1) {
      c = keyBetween(a, c);
      out.push(c);
    }
    out.reverse();
    return out;
  }
  const mid = Math.floor(n / 2);
  const c = keyBetween(a, b);
  return [...nKeys(a, c, mid), c, ...nKeys(c, b, n - mid - 1)];
}

/** n ascending indices after `after` (or at the start when null). */
export function indicesAfter(after: string | null, n: number): string[] {
  return generateNIndicesBetween(after, null, n);
}

/** Ascending comparator for shapes by fractional index. */
export function byIndex(a: { index: string }, b: { index: string }): number {
  return a.index < b.index ? -1 : a.index > b.index ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Legacy (format v1) scheme
// ---------------------------------------------------------------------------

const MIN = ALPHABET[0]!;
const MAX = ALPHABET[ALPHABET.length - 1]!;

function midChar(a: string, b: string): string | null {
  const ia = ALPHABET.indexOf(a);
  const ib = ALPHABET.indexOf(b);
  if (ib - ia < 2) return null;
  return ALPHABET[Math.floor((ia + ib) / 2)]!;
}

/**
 * The format-v1 algorithm, kept ONLY as a fallback for keys that are not valid
 * in the current scheme (hand-built keys in tests, or a legacy key that has not
 * been through io/format.ts yet). It orders correctly under string comparison
 * but its keys grow linearly when appending, and its output is generally not a
 * valid current-scheme key, so nothing on the load path should produce it.
 */
function legacyIndexBetween(a: string | null, b: string | null): string {
  const lo = a ?? '';
  const hi = b ?? '';
  if (lo !== '' && hi !== '' && lo >= hi) {
    throw new Error(`indexBetween: "${lo}" is not before "${hi}"`);
  }

  if (hi === '') {
    if (lo === '') return ALPHABET[Math.floor(ALPHABET.length / 2)] as string;
    for (let k = lo.length - 1; k >= 0; k -= 1) {
      const idx = ALPHABET.indexOf(lo[k] as string);
      if (idx >= 0 && idx < ALPHABET.length - 1) {
        return lo.slice(0, k) + (ALPHABET[idx + 1] as string);
      }
    }
    return lo + (ALPHABET[Math.floor(ALPHABET.length / 2)] as string);
  }

  let prefix = '';
  let i = 0;
  for (;;) {
    const ca = lo[i] ?? MIN;
    const cb = hi[i] ?? MAX;
    if (ca === cb) {
      prefix += ca;
      i += 1;
      continue;
    }
    const mid = midChar(ca, cb);
    if (mid !== null) return prefix + mid;
    prefix += ca;
    i += 1;
    const rest = lo.slice(i);
    if (rest === '') return prefix + midChar(MIN, MAX)!;
    let j = 0;
    while (rest[j] === MAX) {
      prefix += MAX;
      j += 1;
    }
    const cNext = rest[j] ?? MIN;
    const mid2 = midChar(cNext, MAX);
    if (mid2 !== null) return prefix + mid2;
    prefix += cNext;
    i += j + 1;
  }
}
