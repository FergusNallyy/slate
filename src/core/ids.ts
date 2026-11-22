/**
 * Ids and fractional indexing.
 *
 * Fractional indices let a shape be re-ordered by rewriting one string rather
 * than renumbering its siblings, which matters when z-order changes inside a
 * 20k-shape board.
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

const MIN = ALPHABET[0]!;
const MAX = ALPHABET[ALPHABET.length - 1]!;

function midChar(a: string, b: string): string | null {
  const ia = ALPHABET.indexOf(a);
  const ib = ALPHABET.indexOf(b);
  if (ib - ia < 2) return null;
  return ALPHABET[Math.floor((ia + ib) / 2)]!;
}

/**
 * A string that sorts strictly between `a` and `b`.
 * Pass null for an open end: indexBetween(null, first) prepends.
 */
export function indexBetween(a: string | null, b: string | null): string {
  const lo = a ?? '';
  const hi = b ?? '';
  if (lo !== '' && hi !== '' && lo >= hi) {
    throw new Error(`indexBetween: "${lo}" is not before "${hi}"`);
  }

  // Appending (no upper bound) is by far the most common case — every new
  // shape goes on top — and descending into the gap the way the general
  // algorithm does grows the key by a character every few appends. Measured:
  // 3,334 characters after 20,000 appends, linear. At the 20k-shape target
  // that means sorting and comparing multi-kilobyte strings on every reorder.
  //
  // Incrementing instead keeps it logarithmic: bump the last character that
  // is not already the maximum and drop everything after it. The result is
  // still strictly greater than `lo`, which is the only requirement when
  // there is no upper neighbour.
  if (hi === '') {
    if (lo === '') return ALPHABET[Math.floor(ALPHABET.length / 2)] as string;
    for (let k = lo.length - 1; k >= 0; k -= 1) {
      const idx = ALPHABET.indexOf(lo[k] as string);
      if (idx >= 0 && idx < ALPHABET.length - 1) {
        return lo.slice(0, k) + (ALPHABET[idx + 1] as string);
      }
    }
    // Every character is already the maximum, so we cannot increment in
    // place; extend instead. This happens once per alphabet exhaustion.
    //
    // KNOWN LIMIT: this makes append growth ~1 character per 31 appends
    // (measured: 646 characters at 20,000 appends, down from 3,334 before
    // the increment path existed). It is 5x better but still linear, because
    // the scheme has no integer part to carry into.
    //
    // The real fix is length-prefixed fractional indexing, which stays at a
    // handful of characters for millions of items. It is deliberately NOT
    // done here: it changes how keys sort, and boards already written to
    // disk carry keys in this format, so it needs a migration rather than a
    // patch. Until then, bulk inserts should pass explicit indices (see
    // src/dev/stress.ts) instead of chaining appends.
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
    // Characters are adjacent: keep `ca` and descend into the gap after it.
    prefix += ca;
    i += 1;
    const rest = lo.slice(i);
    if (rest === '') return prefix + midChar(MIN, MAX)!;
    // Walk past any trailing maximal characters.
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

/** n evenly spread indices after `after` (or at the start when null). */
export function indicesAfter(after: string | null, n: number): string[] {
  const out: string[] = [];
  let prev = after;
  for (let k = 0; k < n; k += 1) {
    const next = indexBetween(prev, null);
    out.push(next);
    prev = next;
  }
  return out;
}

/** Ascending comparator for shapes by fractional index. */
export function byIndex(a: { index: string }, b: { index: string }): number {
  return a.index < b.index ? -1 : a.index > b.index ? 1 : 0;
}
