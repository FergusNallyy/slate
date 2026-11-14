import { describe, it, expect } from 'vitest';
import type { Rect, ShapeId } from '@/core/types';
import { createSpatialIndex } from './spatial';
import { rectIntersects, rectContainsPoint } from './geometry';

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomRect(rng: () => number, extent: number, maxSize: number): Rect {
  return {
    x: (rng() - 0.5) * extent,
    y: (rng() - 0.5) * extent,
    w: rng() * maxSize,
    h: rng() * maxSize,
  };
}

function bruteForceQuery(entries: Map<ShapeId, Rect>, area: Rect): Set<ShapeId> {
  const result = new Set<ShapeId>();
  for (const [id, bounds] of entries) {
    if (rectIntersects(bounds, area)) result.add(id);
  }
  return result;
}

function bruteForcePoint(entries: Map<ShapeId, Rect>, x: number, y: number): Set<ShapeId> {
  const result = new Set<ShapeId>();
  for (const [id, bounds] of entries) {
    if (rectContainsPoint(bounds, x, y)) result.add(id);
  }
  return result;
}

describe('basic set/remove/clear/size', () => {
  it('tracks size across inserts, moves and removals', () => {
    const idx = createSpatialIndex(100);
    expect(idx.size).toBe(0);
    idx.set('a', { x: 0, y: 0, w: 10, h: 10 });
    idx.set('b', { x: 50, y: 50, w: 10, h: 10 });
    expect(idx.size).toBe(2);
    // moving an existing id must not double-count
    idx.set('a', { x: 500, y: 500, w: 10, h: 10 });
    expect(idx.size).toBe(2);
    idx.remove('b');
    expect(idx.size).toBe(1);
    idx.clear();
    expect(idx.size).toBe(0);
  });

  it('removing a moved shape leaves no stale entries in its old cell', () => {
    const idx = createSpatialIndex(10);
    idx.set('a', { x: 0, y: 0, w: 1, h: 1 });
    idx.set('a', { x: 1000, y: 1000, w: 1, h: 1 });
    const out: ShapeId[] = [];
    idx.query({ x: -5, y: -5, w: 10, h: 10 }, out);
    expect(out).not.toContain('a');
  });

  it('remove on an unknown id is a no-op', () => {
    const idx = createSpatialIndex(10);
    expect(() => idx.remove('nope')).not.toThrow();
  });
});

describe('query() appends without clearing the caller array', () => {
  it('keeps prior contents and only appends', () => {
    const idx = createSpatialIndex(50);
    idx.set('a', { x: 0, y: 0, w: 10, h: 10 });
    const out: ShapeId[] = ['preexisting'];
    const returned = idx.query({ x: -5, y: -5, w: 20, h: 20 }, out);
    expect(returned).toBe(out);
    expect(out[0]).toBe('preexisting');
    expect(out).toContain('a');
  });

  it('does not report the same id twice even when its bounds span many cells', () => {
    const idx = createSpatialIndex(10);
    idx.set('a', { x: 0, y: 0, w: 95, h: 5 }); // spans many cells on the x axis
    const out: ShapeId[] = [];
    idx.query({ x: -100, y: -100, w: 300, h: 300 }, out);
    const count = out.filter((id) => id === 'a').length;
    expect(count).toBe(1);
  });
});

describe('query correctness vs brute force', () => {
  it('never under-reports across many random queries', () => {
    const rng = mulberry32(12345);
    const idx = createSpatialIndex(64);
    const reference = new Map<ShapeId, Rect>();

    for (let i = 0; i < 500; i++) {
      const id = `s${i}`;
      const r = randomRect(rng, 2000, 150);
      reference.set(id, r);
      idx.set(id, r);
    }

    for (let q = 0; q < 50; q++) {
      const area = randomRect(rng, 2500, 400);
      const expected = bruteForceQuery(reference, area);
      const out: ShapeId[] = [];
      idx.query(area, out);
      const got = new Set(out);

      for (const id of expected) {
        expect(got.has(id)).toBe(true);
      }
    }
  });

  it('every reported id actually exists in the index (no phantom ids)', () => {
    const rng = mulberry32(999);
    const idx = createSpatialIndex(64);
    const reference = new Map<ShapeId, Rect>();
    for (let i = 0; i < 200; i++) {
      const id = `s${i}`;
      const r = randomRect(rng, 1000, 80);
      reference.set(id, r);
      idx.set(id, r);
    }
    const out: ShapeId[] = [];
    idx.query({ x: -600, y: -600, w: 1200, h: 1200 }, out);
    for (const id of out) {
      expect(reference.has(id)).toBe(true);
    }
  });

  it('queryPoint never under-reports', () => {
    const rng = mulberry32(42);
    const idx = createSpatialIndex(32);
    const reference = new Map<ShapeId, Rect>();
    for (let i = 0; i < 300; i++) {
      const id = `s${i}`;
      const r = randomRect(rng, 800, 100);
      reference.set(id, r);
      idx.set(id, r);
    }
    for (let q = 0; q < 50; q++) {
      const x = (rng() - 0.5) * 800;
      const y = (rng() - 0.5) * 800;
      const expected = bruteForcePoint(reference, x, y);
      const out: ShapeId[] = [];
      idx.queryPoint(x, y, out);
      const got = new Set(out);
      for (const id of expected) {
        expect(got.has(id)).toBe(true);
      }
    }
  });

  it('handles a shape far larger than the grid (huge-shape overflow path)', () => {
    const idx = createSpatialIndex(10);
    idx.set('huge', { x: -1e6, y: -1e6, w: 2e6, h: 2e6 });
    idx.set('tiny', { x: 0, y: 0, w: 1, h: 1 });

    const out: ShapeId[] = [];
    idx.query({ x: 500, y: 500, w: 10, h: 10 }, out);
    // 'huge' covers this area, 'tiny' does not.
    expect(out).toContain('huge');
    expect(out).not.toContain('tiny');

    const out2: ShapeId[] = [];
    idx.queryPoint(0, 0, out2);
    expect(out2).toContain('huge');
    expect(out2).toContain('tiny');
  });
});

describe('suggestedCellSize', () => {
  it('returns the current cell size when empty', () => {
    const idx = createSpatialIndex(123);
    expect(idx.suggestedCellSize()).toBe(123);
  });

  it('is roughly 2x the median shape size', () => {
    const idx = createSpatialIndex(50);
    const sizes = [10, 20, 30, 40, 50];
    sizes.forEach((s, i) => idx.set(`s${i}`, { x: i * 1000, y: 0, w: s, h: s }));
    // median size is 30, so suggestion should be close to 60
    expect(idx.suggestedCellSize()).toBeCloseTo(60, 0);
  });

  it('clamps absurdly small or large medians to a sensible range', () => {
    const tiny = createSpatialIndex(50);
    tiny.set('a', { x: 0, y: 0, w: 0, h: 0 });
    expect(tiny.suggestedCellSize()).toBeGreaterThan(0);

    const huge = createSpatialIndex(50);
    huge.set('a', { x: 0, y: 0, w: 1e12, h: 1e12 });
    expect(Number.isFinite(huge.suggestedCellSize())).toBe(true);
    expect(huge.suggestedCellSize()).toBeLessThanOrEqual(1e6);
  });
});

describe('rebuild', () => {
  it('preserves all entries and query correctness at a new cell size', () => {
    const rng = mulberry32(7);
    const idx = createSpatialIndex(64);
    const reference = new Map<ShapeId, Rect>();
    for (let i = 0; i < 200; i++) {
      const id = `s${i}`;
      const r = randomRect(rng, 1000, 60);
      reference.set(id, r);
      idx.set(id, r);
    }

    idx.rebuild(16);
    expect(idx.size).toBe(reference.size);

    for (let q = 0; q < 20; q++) {
      const area = randomRect(rng, 1200, 300);
      const expected = bruteForceQuery(reference, area);
      const out: ShapeId[] = [];
      idx.query(area, out);
      const got = new Set(out);
      for (const id of expected) {
        expect(got.has(id)).toBe(true);
      }
    }
  });
});

describe('query cost on an infinite canvas', () => {
  // Regression: the original implementation swept every cell in the query
  // rect, so a zoomed-right-out viewport (~1e9 world units across, ~3e6 cells
  // per axis) cost ~9e12 iterations and froze the tab hard enough that it
  // could not even reload. Query cost must track CONTENTS, not AREA.
  it('answers a viewport-sized-as-the-universe query promptly', () => {
    const index = createSpatialIndex(512);
    for (let i = 0; i < 500; i++) {
      index.set(`s${i}`, { x: (i % 25) * 110, y: Math.floor(i / 25) * 90, w: 80, h: 60 });
    }

    const huge = { x: -7.68e8, y: -7.68e8, w: 1.536e9, h: 1.536e9 };
    const out: string[] = [];
    const t0 = Date.now();
    index.query(huge, out);
    const elapsed = Date.now() - t0;

    // Every shape sits inside that rect, so none may be missed.
    expect(out.length).toBe(500);
    // Generous bound: the broken version would never finish at all.
    expect(elapsed).toBeLessThan(250);
  });

  it('still never under-reports when falling back to the entry scan', () => {
    const index = createSpatialIndex(64);
    const shapes = Array.from({ length: 200 }, (_, i) => ({
      id: `s${i}`,
      b: { x: Math.random() * 4000 - 2000, y: Math.random() * 4000 - 2000, w: 30, h: 20 },
    }));
    for (const s of shapes) index.set(s.id, s.b);

    // A rect large enough to trip the entry-scan path.
    const area = { x: -1e7, y: -1e7, w: 2e7, h: 2e7 };
    const out: string[] = [];
    index.query(area, out);

    const brute = shapes
      .filter(
        (s) =>
          s.b.x <= area.x + area.w &&
          s.b.x + s.b.w >= area.x &&
          s.b.y <= area.y + area.h &&
          s.b.y + s.b.h >= area.y
      )
      .map((s) => s.id);

    for (const id of brute) expect(out).toContain(id);
  });
});
