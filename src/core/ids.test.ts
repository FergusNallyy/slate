import { describe, it, expect } from 'vitest';
import { byIndex, generateNIndicesBetween, indexBetween, indicesAfter, isValidIndex } from '@/core/ids';

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sorted = (xs: string[]): boolean => xs.every((x, i) => i === 0 || (xs[i - 1] as string) < x);

describe('isValidIndex', () => {
  it('accepts well-formed keys', () => {
    for (const k of ['a0', 'a1', 'az', 'b00', 'Zz', 'a0V', 'Y00', 'a1G']) expect(isValidIndex(k)).toBe(true);
  });
  it('rejects malformed keys', () => {
    for (const k of ['', 'a', 'b0', 'a0A0', 'a00', '0', 'a-', 'A' + '0'.repeat(26), 'z', 'V'])
      expect(isValidIndex(k)).toBe(false);
    expect(isValidIndex(null)).toBe(false);
    expect(isValidIndex(5)).toBe(false);
  });
});

describe('indexBetween', () => {
  it('starts at a0 and orders ends', () => {
    expect(indexBetween(null, null)).toBe('a0');
    expect(indexBetween('a0', null) > 'a0').toBe(true);
    expect(indexBetween(null, 'a0') < 'a0').toBe(true);
    expect(indexBetween('', '')).toBe('a0');
  });

  it('throws when a >= b', () => {
    expect(() => indexBetween('a1', 'a0')).toThrow();
    expect(() => indexBetween('a1', 'a1')).toThrow();
  });

  it('integer carry keeps string order (az -> b00, Za -> Zb ... -> Y)', () => {
    expect(indexBetween('az', null)).toBe('b00');
    expect('az' < 'b00').toBe(true);
    expect(indexBetween('a0', null)).toBe('a1');
    expect(indexBetween(null, 'a0')).toBe('Zz');
  });

  it('random insert sequences always produce strictly ordered, valid keys', () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const r = rng(seed);
      const list: string[] = [];
      for (let i = 0; i < 400; i += 1) {
        const at = Math.floor(r() * (list.length + 1));
        const k = indexBetween(list[at - 1] ?? null, list[at] ?? null);
        expect(isValidIndex(k)).toBe(true);
        list.splice(at, 0, k);
      }
      expect(sorted(list)).toBe(true);
    }
  });

  it('20,000 appends stay tiny', () => {
    let prev: string | null = null;
    let max = 0;
    for (let i = 0; i < 20000; i += 1) {
      const k = indexBetween(prev, null);
      if (prev !== null) expect(k > prev).toBe(true);
      max = Math.max(max, k.length);
      prev = k;
    }
    expect(max).toBeLessThanOrEqual(8);
  });

  it('20,000 prepends stay tiny', () => {
    let next: string | null = null;
    let max = 0;
    for (let i = 0; i < 20000; i += 1) {
      const k = indexBetween(null, next);
      if (next !== null) expect(k < next).toBe(true);
      max = Math.max(max, k.length);
      next = k;
    }
    expect(max).toBeLessThanOrEqual(8);
  });

  it('one million integer appends stay short', () => {
    let prev = 'a0';
    for (let i = 0; i < 1_000_000; i += 1) prev = indexBetween(prev, null);
    expect(prev.length).toBeLessThanOrEqual(6);
  });

  it('repeatedly inserting into the same gap grows slowly', () => {
    const lo = 'a0';
    let hi = 'a1';
    for (let i = 0; i < 2000; i += 1) {
      const k = indexBetween(lo, hi);
      expect(k > lo && k < hi).toBe(true);
      hi = k; // always squeeze against the lower neighbour
    }
    // Inherent to fractional indexing: ~1 char per log2(62) ~ 6 halvings of one gap.
    expect(hi.length).toBeLessThan(2 + 2000 / 4);
    let lo2 = 'a0';
    const hi2 = 'a1';
    for (let i = 0; i < 2000; i += 1) {
      const k = indexBetween(lo2, hi2);
      expect(k > lo2 && k < hi2).toBe(true);
      lo2 = k; // squeeze against the upper neighbour
    }
    expect(lo2.length).toBeLessThan(2 + 2000 / 4);
  });

  it('inserting between random neighbours stays short', () => {
    const r = rng(99);
    const list = indicesAfter(null, 1000);
    for (let i = 0; i < 3000; i += 1) {
      const at = 1 + Math.floor(r() * (list.length - 1));
      list.splice(at, 0, indexBetween(list[at - 1] as string, list[at] as string));
    }
    expect(sorted(list)).toBe(true);
    expect(Math.max(...list.map((k) => k.length))).toBeLessThan(16);
  });

  it('falls back to string-correct ordering for legacy keys', () => {
    const k = indexBetween('V', null);
    expect(k > 'V').toBe(true);
    const m = indexBetween('a', 'c');
    expect(m > 'a' && m < 'c').toBe(true);
    const p = indexBetween(null, 'z');
    expect(p < 'z').toBe(true);
    const list = generateNIndicesBetween('a', 'z', 5);
    expect(sorted(['a', ...list, 'z'])).toBe(true);
  });
});

describe('indicesAfter / generateNIndicesBetween', () => {
  it('returns n ascending valid keys, compact', () => {
    const ks = indicesAfter(null, 20000);
    expect(ks).toHaveLength(20000);
    expect(sorted(ks)).toBe(true);
    expect(ks.every(isValidIndex)).toBe(true);
    expect(Math.max(...ks.map((k) => k.length))).toBeLessThanOrEqual(4);
    expect(indicesAfter(null, 0)).toEqual([]);
  });

  it('continues after an existing key', () => {
    const ks = indicesAfter('a5', 3);
    expect(ks.every((k) => k > 'a5')).toBe(true);
    expect(sorted(ks)).toBe(true);
  });

  it('fills a bounded gap evenly and in order', () => {
    const ks = generateNIndicesBetween('a0', 'a1', 100);
    expect(ks).toHaveLength(100);
    expect(sorted(['a0', ...ks, 'a1'])).toBe(true);
    expect(Math.max(...ks.map((k) => k.length))).toBeLessThanOrEqual(5);
  });

  it('works for prepend and unbounded-both', () => {
    const before = generateNIndicesBetween(null, 'a0', 50);
    expect(sorted([...before, 'a0'])).toBe(true);
    const both = generateNIndicesBetween(null, null, 50);
    expect(sorted(both)).toBe(true);
  });
});

describe('byIndex', () => {
  it('sorts with plain string comparison across integer lengths', () => {
    const keys = ['b00', 'az', 'Zz', 'a0', 'a0V', 'Y00', 'a1'];
    const shapes = keys.map((index) => ({ index }));
    shapes.sort(byIndex);
    expect(shapes.map((s) => s.index)).toEqual(['Y00', 'Zz', 'a0', 'a0V', 'a1', 'az', 'b00']);
    expect(shapes.map((s) => s.index)).toEqual([...keys].sort());
  });
});
