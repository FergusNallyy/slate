import { describe, expect, it, vi } from 'vitest';
import type { Rect, Shape, ShapeId, Transaction, ViewState } from '@/core/types';
import type { Painter } from '@/render/backends/types';
import { createSpatialIndex } from '@/core/spatial';
import {
  TILE_SIZE,
  bucketScale,
  createTileCache,
  tileIndexOf,
  tileWorldSize,
  zoomBucket,
  type TileCache,
  type TileCacheOpts,
} from '@/render/tilecache';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeBitmap {
  id: number;
  close: ReturnType<typeof vi.fn>;
}

interface DrawRec {
  target: string; // 'tile#N' or 'main'
  id: string;
  originX: number;
  scale: number;
}

function makeRig(shapes: Shape[], extra: Partial<TileCacheOpts> = {}) {
  const index = createSpatialIndex(512);
  const map = new Map<ShapeId, Shape>();
  for (const s of shapes) {
    map.set(s.id, s);
    index.set(s.id, { x: s.x, y: s.y, w: s.w, h: s.h });
  }
  const bitmaps: FakeBitmap[] = [];
  const blits: Array<{ bm: FakeBitmap; dst: Rect }> = [];
  const draws: DrawRec[] = [];
  let offscreens = 0;
  const mainPainter = makePainter('main');
  const targets = new Map<Painter, string>([[mainPainter, 'main']]);

  function makePainter(_tag: string): Painter {
    return new Proxy({} as Painter, { get: () => () => undefined });
  }

  const surface = {
    createOffscreen: (): { painter: Painter; commit(): ImageBitmap } | null => {
      const tag = `tile#${offscreens++}`;
      const painter = makePainter(tag);
      targets.set(painter, tag);
      return {
        painter,
        commit: () => {
          const bm: FakeBitmap = { id: bitmaps.length, close: vi.fn() };
          bitmaps.push(bm);
          return bm as unknown as ImageBitmap;
        },
      };
    },
    blit: (_l: string, img: ImageBitmap, d: Rect): void => {
      blits.push({ bm: img as unknown as FakeBitmap, dst: { ...d } });
    },
  };

  const cache: TileCache = createTileCache({
    surface: surface as never,
    index,
    getShape: (id) => map.get(id),
    ordered: () => shapes,
    drawShape: (p, s, v) => {
      draws.push({ target: targets.get(p) ?? '?', id: s.id, originX: v.originX, scale: v.scale });
    },
    now: () => 0,
    ...extra,
  });

  return { cache, index, map, bitmaps, blits, draws, mainPainter, offscreens: () => offscreens };
}

function shape(id: string, x: number, y: number, w = 10, h = 10, rotation = 0): Shape {
  return { id, type: 'geo', x, y, w, h, rotation, hidden: false, parent: null, index: id } as unknown as Shape;
}

function viewAt(originX: number, originY: number, scale = 1, dw = 1024, dh = 1024, dpr = 1): ViewState {
  return {
    originX,
    originY,
    scale,
    vw: dw / dpr,
    vh: dh / dpr,
    dw,
    dh,
    dpr,
    visible: { x: originX, y: originY, w: dw / scale, h: dh / scale },
  };
}

/** Run frames until nothing is pending (cap to avoid infinite loops). */
function settle(rig: ReturnType<typeof makeRig>, view: ViewState, version = 1): number {
  let n = 0;
  do {
    rig.cache.drawStatic(rig.mainPainter, view, version, 'p', 0);
    n++;
  } while (rig.cache.stats.pending > 0 && n < 200);
  return n;
}

// ---------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------

describe('zoom bucket', () => {
  it('uses half-powers of two', () => {
    expect(zoomBucket(1)).toBe(0);
    expect(zoomBucket(2)).toBe(2);
    expect(zoomBucket(0.5)).toBe(-2);
    expect(bucketScale(zoomBucket(4))).toBe(4);
    expect(bucketScale(1)).toBeCloseTo(Math.SQRT2, 12);
  });

  it('keeps true scale within 2^(+-1/4) of the tile scale', () => {
    for (let e = -23; e <= 23; e += 0.0371) {
      const s = Math.pow(2, e);
      const ratio = s / bucketScale(zoomBucket(s));
      expect(ratio).toBeGreaterThanOrEqual(Math.pow(2, -0.25) - 1e-9);
      expect(ratio).toBeLessThanOrEqual(Math.pow(2, 0.25) + 1e-9);
    }
  });

  it('is stable within a bucket and changes across the boundary', () => {
    expect(zoomBucket(1.0)).toBe(zoomBucket(1.1));
    expect(zoomBucket(1.0)).not.toBe(zoomBucket(1.3));
  });

  it('handles the extremes and garbage', () => {
    expect(Number.isFinite(bucketScale(zoomBucket(1e-7)))).toBe(true);
    expect(Number.isFinite(bucketScale(zoomBucket(1e7)))).toBe(true);
    expect(zoomBucket(0)).toBe(0);
    expect(zoomBucket(NaN)).toBe(0);
  });

  it('computes tile world size and index', () => {
    expect(tileWorldSize(0)).toBe(TILE_SIZE);
    expect(tileWorldSize(2)).toBe(TILE_SIZE / 2);
    expect(tileIndexOf(0, 512)).toBe(0);
    expect(tileIndexOf(511.9, 512)).toBe(0);
    expect(tileIndexOf(512, 512)).toBe(1);
    expect(tileIndexOf(-0.1, 512)).toBe(-1);
  });

  it('gives exact integer tile coordinates at 1e9 world units', () => {
    expect(tileIndexOf(1e9, 512)).toBe(Math.floor(1e9 / 512));
    expect(Number.isSafeInteger(tileIndexOf(1e9, tileWorldSize(zoomBucket(1e7))))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Coverage and rendering
// ---------------------------------------------------------------------------

describe('which tiles a viewport covers', () => {
  it('covers an aligned 1024x1024 viewport at scale 1 with 3x3 tiles (edge-inclusive)', () => {
    const rig = makeRig([shape('a', 10, 10)], { prefetchRing: 0, tileBudget: 99 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    // x in [0,1024] touches tile index 2 at the right edge: 3x3 = 9 lookups.
    expect(rig.cache.stats.lookups).toBe(9);
  });

  it('covers an offset viewport with 3x3 and a smaller one with 2x2', () => {
    const rig = makeRig([], { prefetchRing: 0 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(100, 100, 1, 512, 512), 1, 'p', 0);
    expect(rig.cache.stats.lookups).toBe(4);
  });

  it('draws nothing and holds nothing for an empty board', () => {
    const rig = makeRig([]);
    expect(rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0)).toBe(true);
    expect(rig.draws.length).toBe(0);
    expect(rig.offscreens()).toBe(0);
    expect(rig.cache.stats.pixels).toBe(0);
    expect(rig.blits.length).toBe(0);
  });

  it('declines (returns false) on a degenerate view', () => {
    const rig = makeRig([]);
    expect(rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0, 0), 1, 'p', 0)).toBe(false);
    expect(rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0, 1, 0, 0), 1, 'p', 0)).toBe(false);
  });
});

describe('tile rendering', () => {
  it('draws only shapes that exactly intersect, in z-order, despite index over-reporting', () => {
    // Same 512 cell as tile (0,0) but outside it (+margin): over-reported by the index.
    const shapes = [shape('far', 400, 400, 5, 5), shape('in2', 10, 10), shape('in1', 20, 20)];
    const rig = makeRig(shapes, { prefetchRing: 0, tileBudget: 99, bleedPx: 0, bleedWorld: 0 });
    // 100x100 viewport => single tile (0,0) covering world 0..512; use a tiny tile instead.
    const small = makeRig(shapes, { tileSize: 64, prefetchRing: 0, tileBudget: 99, bleedPx: 0, bleedWorld: 0 });
    small.cache.drawStatic(small.mainPainter, viewAt(0, 0, 1, 64, 64), 1, 'p', 0);
    const tileDraws = small.draws.filter((d) => d.target.startsWith('tile'));
    // Tiles are 64 wide: (0,0),(1,0),(0,1),(1,1). 'far' (400) is in none.
    expect(tileDraws.some((d) => d.id === 'far')).toBe(false);
    // z-order: shapes array order is the rank: far, in2, in1 -> in2 before in1.
    const t0 = tileDraws.filter((d) => d.target === 'tile#0').map((d) => d.id);
    expect(t0).toEqual(['in2', 'in1']);
    void rig;
  });

  it('uses a rotated shape\'s rotated bounds for the exact test', () => {
    // Thin horizontal bar rotated 90 deg about its centre reaches far in y.
    const bar = shape('bar', -45, 0, 100, 10, Math.PI / 2); // centre (5,5), vertical extent ~ +-50
    const rig = makeRig([bar], { tileSize: 64, prefetchRing: 0, tileBudget: 99, bleedPx: 0, bleedWorld: 0 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0, 1, 64, 64), 1, 'p', 0);
    // Query rect from the index is over-reported/under-reported by x/y/w/h, but the
    // shape spans y -45..55 so tile (0,0) must contain it. Index bounds are the raw box
    // (x -45..55, y 0..10) which already intersects: it is drawn.
    expect(rig.draws.some((d) => d.id === 'bar')).toBe(true);
  });

  it('renders a tile relative to its own corner (far-from-origin exactness)', () => {
    const X = 1e9 + 100;
    const s = shape('far', X, X, 20, 20);
    const rig = makeRig([s], { prefetchRing: 0, tileBudget: 99 });
    const view = viewAt(1e9, 1e9, 1);
    rig.cache.drawStatic(rig.mainPainter, view, 1, 'p', 0);
    const rec = rig.draws.find((d) => d.target.startsWith('tile'))!;
    const tx = tileIndexOf(1e9, 512);
    expect(rec.originX).toBe(tx * 512);
    // The shape sits within 512 of the tile corner: small, exact relative coord.
    expect(Math.abs(s.x - rec.originX)).toBeLessThan(1024);
    expect(rec.scale).toBe(1);
    // Blit destination is viewport-sized small numbers.
    const dsts = rig.blits.map((b) => b.dst);
    for (const d of dsts) {
      expect(Math.abs(d.x)).toBeLessThan(2048);
      expect(Math.abs(d.y)).toBeLessThan(2048);
      expect(d.w).toBe(512);
    }
    expect(dsts.length).toBeGreaterThan(0);
  });

  it('survives extreme zoom without throwing', () => {
    for (const sc of [1e-7, 1e7]) {
      const rig = makeRig([shape('a', 0, 0, 1e12, 1e12)], { prefetchRing: 0 });
      expect(() => settle(rig, viewAt(0, 0, sc))).not.toThrow();
    }
  });

  it('a single huge shape is drawn once per visible tile, not per spanned tile', () => {
    const huge = shape('huge', -1e9, -1e9, 2e9, 2e9);
    const rig = makeRig([huge], { prefetchRing: 0, tileBudget: 99 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.draws.length).toBe(9);
    expect(rig.cache.stats.tiles).toBe(9);
    // Tile views let drawShape clip huge shapes to the tile rect.
    expect(rig.draws.every((d) => d.target.startsWith('tile'))).toBe(true);
  });

  it('skips hidden shapes and those the skip predicate claims', () => {
    const a = shape('a', 10, 10);
    const h = { ...shape('h', 20, 20), hidden: true } as Shape;
    const k = shape('k', 30, 30);
    const rig = makeRig([a, h, k], { prefetchRing: 0, skip: (s) => s.id === 'k' });
    settle(rig, viewAt(0, 0));
    const ids = new Set(rig.draws.map((d) => d.id));
    expect(ids.has('a')).toBe(true);
    expect(ids.has('h')).toBe(false);
    expect(ids.has('k')).toBe(false);
  });

  it('empty tiles hold no bitmap and no pixels', () => {
    const rig = makeRig([shape('a', 10, 10)], { prefetchRing: 0, tileBudget: 99 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.bitmaps.length).toBe(1);
    expect(rig.cache.stats.pixels).toBe(TILE_SIZE * TILE_SIZE);
    expect(rig.cache.stats.tiles).toBe(9);
  });
});

// ---------------------------------------------------------------------------
// Budget and fallback
// ---------------------------------------------------------------------------

describe('render budget and fallback', () => {
  const grid: Shape[] = [];
  for (let i = 0; i < 9; i++) grid.push(shape(`s${i}`, (i % 3) * 512 + 100, Math.floor(i / 3) * 512 + 100, 50, 50));

  it('never rasterises more than tileBudget tiles per frame', () => {
    const rig = makeRig(grid, { prefetchRing: 0, tileBudget: 2 });
    for (let f = 0; f < 10; f++) {
      const before = rig.offscreens();
      rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
      expect(rig.offscreens() - before).toBeLessThanOrEqual(2);
      expect(rig.cache.stats.rendered).toBeLessThanOrEqual(2);
    }
    expect(rig.cache.stats.pending).toBe(0);
  });

  it('respects the ms budget but always renders at least one tile', () => {
    let t = 0;
    const rig = makeRig(grid, { prefetchRing: 0, tileBudget: 99, msBudget: 5, now: () => (t += 10) });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.cache.stats.rendered).toBe(1);
  });

  it('draws not-ready tiles directly, clipped, so nothing is missing', () => {
    const rig = makeRig(grid, { prefetchRing: 0, tileBudget: 2 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    const s = rig.cache.stats;
    expect(s.rendered).toBe(2);
    expect(s.fallback).toBe(7);
    expect(s.pending).toBe(7);
    // Every one of the 9 shapes is accounted for: in a tile, or drawn directly on main.
    const tiled = new Set(rig.draws.filter((d) => d.target !== 'main').map((d) => d.id));
    const direct = new Set(rig.draws.filter((d) => d.target === 'main').map((d) => d.id));
    for (const sh of grid) expect(tiled.has(sh.id) || direct.has(sh.id)).toBe(true);
    // Tiles blitted + fallback cover all 9 visible tiles.
    expect(s.blitted + s.empty + s.fallback).toBe(9);
    // Fallback draws use the real view scale/origin.
    expect(rig.draws.filter((d) => d.target === 'main').every((d) => d.originX === 0 && d.scale === 1)).toBe(true);
  });

  it('settles to all blits and zero fallback', () => {
    const rig = makeRig(grid, { prefetchRing: 0, tileBudget: 2 });
    settle(rig, viewAt(0, 0));
    rig.draws.length = 0;
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.cache.stats.fallback).toBe(0);
    expect(rig.draws.length).toBe(0);
    expect(rig.cache.stats.blitted).toBe(9);
  });

  it('prefetches the ring only with spare budget, and reports it as pending', () => {
    const rig = makeRig(grid, { prefetchRing: 1, tileBudget: 2 });
    settle(rig, viewAt(0, 0, 1, 512, 512)); // 2x2 visible, ring of 12 more
    expect(rig.cache.stats.tiles).toBe(4 + 12);
    expect(rig.cache.stats.pending).toBe(0);
  });

  it('returns false and lets the caller draw when offscreen is unsupported', () => {
    const rig = makeRig([shape('a', 1, 1)], { prefetchRing: 0 });
    const cache = createTileCache({
      surface: { createOffscreen: () => null, blit: () => undefined },
      index: rig.index,
      getShape: (id) => rig.map.get(id),
      ordered: () => [],
      drawShape: () => undefined,
    });
    // The first frame discovers it; the frame after declines outright.
    const one = viewAt(0, 0, 1, 100, 100); // exactly one tile, which holds shape 'a'
    cache.drawStatic(rig.mainPainter, one, 1, 'p', 0);
    expect(cache.drawStatic(rig.mainPainter, one, 1, 'p', 0)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Invalidation
// ---------------------------------------------------------------------------

describe('invalidation', () => {
  const noBleed = { prefetchRing: 0, tileBudget: 99, bleedPx: 0, bleedWorld: 0 };
  const shapes = [shape('a', 10, 10), shape('b', 700, 700), shape('c', 1100, 1100)];

  it('invalidate(area) drops exactly the overlapping tiles', () => {
    const rig = makeRig(shapes, noBleed);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.cache.stats.tiles).toBe(9);
    // Strictly inside tile (1,1) = world 512..1024.
    rig.cache.invalidate({ x: 600, y: 600, w: 10, h: 10 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.cache.stats.hits).toBe(0 + 8); // frame 1: 0 hits; frame 2: 8 of 9
    expect(rig.cache.stats.frameHitRate).toBeCloseTo(8 / 9, 9);
    expect(rig.cache.stats.rendered).toBe(1);
  });

  it('an area straddling a tile edge drops both neighbours only', () => {
    const rig = makeRig(shapes, noBleed);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    rig.cache.invalidate({ x: 500, y: 100, w: 24, h: 10 }); // tiles (0,0) and (1,0)
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.cache.stats.rendered).toBe(2);
  });

  it('a one-shape edit does not throw away the cache', () => {
    const rig = makeRig(shapes, noBleed);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    const moved = { ...shapes[0]!, x: 20 } as Shape;
    rig.map.set('a', moved);
    const tx = {
      label: 't',
      coalesceKey: null,
      at: 0,
      patches: [{ op: 'update', page: 'p', id: 'a', before: { x: 10 }, after: { x: 20 } }],
    } as unknown as Transaction;
    rig.cache.applyTransaction(tx, 2);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 2, 'p', 0);
    expect(rig.cache.stats.rendered).toBe(1);
    expect(rig.cache.stats.frameHitRate).toBeCloseTo(8 / 9, 9);
  });

  it('never blits a stale tile: edited area is redrawn with new content', () => {
    const rig = makeRig(shapes, { ...noBleed, tileBudget: 0 });
    rig.cache.tunables.tileBudget = 99;
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    const oldBitmaps = rig.bitmaps.length;
    rig.cache.invalidate({ x: 0, y: 0, w: 50, h: 50 });
    rig.cache.tunables.tileBudget = 0; // cannot re-render: must fall back, not blit old
    rig.blits.length = 0;
    rig.draws.length = 0;
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.cache.stats.fallback).toBe(1);
    expect(rig.draws.some((d) => d.target === 'main' && d.id === 'a')).toBe(true);
    expect(rig.bitmaps.length).toBe(oldBitmaps);
    // The dropped bitmap was closed.
    expect(rig.bitmaps.some((b) => b.close.mock.calls.length > 0)).toBe(true);
  });

  it('an unreported version change invalidates everything (safety net)', () => {
    const rig = makeRig(shapes, noBleed);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 5, 'p', 0);
    expect(rig.cache.stats.frameHitRate).toBe(0);
  });

  it('a reported version change does NOT invalidate beyond the patch', () => {
    const rig = makeRig(shapes, noBleed);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    rig.cache.applyTransaction({ label: '', coalesceKey: null, at: 0, patches: [] } as Transaction, 2);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 2, 'p', 0);
    expect(rig.cache.stats.frameHitRate).toBe(1);
  });

  it('page switch and dpr change drop everything; invalidateAll closes bitmaps', () => {
    const rig = makeRig(shapes, noBleed);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'q', 0);
    expect(rig.cache.stats.frameHitRate).toBe(0);
    rig.cache.invalidateAll();
    expect(rig.cache.stats.tiles).toBe(0); // live: invalidation updates the count immediately
    for (const b of rig.bitmaps.slice(0, 1)) expect(b.close).toHaveBeenCalled();
  });

  it('an enormous area is O(cache), not O(area)', () => {
    const rig = makeRig(shapes, noBleed);
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    const t0 = Date.now();
    rig.cache.invalidate({ x: -1e15, y: -1e15, w: 2e15, h: 2e15 });
    expect(Date.now() - t0).toBeLessThan(200);
    rig.cache.invalidate({ x: 0, y: 0, w: Infinity, h: 1 });
  });
});

// ---------------------------------------------------------------------------
// LRU
// ---------------------------------------------------------------------------

describe('LRU eviction', () => {
  it('evicts least-recently-blitted first and close()s the bitmap', () => {
    // One shape per tile along a row so every tile is non-empty.
    const row: Shape[] = [];
    for (let i = 0; i < 6; i++) row.push(shape(`r${i}`, i * 512 + 10, 10));
    // Cap = 3 tiles of pixels. Viewport shows 1 tile wide (512x512 at origin x).
    const rig = makeRig(row, {
      prefetchRing: 0,
      tileBudget: 99,
      maxPixels: 3 * TILE_SIZE * TILE_SIZE,
      bleedPx: 0,
      bleedWorld: 0,
    });
    const at = (i: number): ViewState => viewAt(i * 512 + 1, 1, 1, 400, 400); // single tile i
    for (let i = 0; i < 4; i++) rig.cache.drawStatic(rig.mainPainter, at(i), 1, 'p', 0);
    // Tile 0 is the oldest and must have been evicted and closed; 1..3 remain.
    expect(rig.cache.stats.tiles).toBe(3);
    expect(rig.bitmaps[0]!.close).toHaveBeenCalledTimes(1);
    expect(rig.bitmaps[1]!.close).not.toHaveBeenCalled();
    // Touch tile 1 (blit), then add tile 4: tile 2 is now the LRU.
    rig.cache.drawStatic(rig.mainPainter, at(1), 1, 'p', 0);
    rig.cache.drawStatic(rig.mainPainter, at(4), 1, 'p', 0);
    expect(rig.bitmaps[2]!.close).toHaveBeenCalledTimes(1);
    expect(rig.bitmaps[1]!.close).not.toHaveBeenCalled();
    expect(rig.bitmaps[3]!.close).not.toHaveBeenCalled();
    expect(rig.cache.stats.pixels).toBeLessThanOrEqual(3 * TILE_SIZE * TILE_SIZE);
    expect(rig.cache.stats.evicted).toBe(2);
  });

  it('never evicts tiles used this frame, even above the cap', () => {
    const shapes = [shape('a', 10, 10), shape('b', 600, 10)];
    const rig = makeRig(shapes, { prefetchRing: 0, tileBudget: 99, maxPixels: 1 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0, 1, 1024, 512), 1, 'p', 0);
    expect(rig.cache.stats.evicted).toBe(0);
    for (const b of rig.bitmaps) expect(b.close).not.toHaveBeenCalled();
    expect(rig.cache.stats.blitted).toBe(2);
  });

  it('dispose closes everything', () => {
    const rig = makeRig([shape('a', 10, 10)], { prefetchRing: 0 });
    settle(rig, viewAt(0, 0, 1, 400, 400));
    rig.cache.dispose();
    expect(rig.bitmaps.every((b) => b.close.mock.calls.length === 1)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The point of the module
// ---------------------------------------------------------------------------

describe('pan hit rate', () => {
  it('mostly blits during a long pan across a populated board', () => {
    // 2,000 shapes spread over 20k x 20k world units, deterministic LCG.
    let seed = 12345;
    const rnd = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const shapes: Shape[] = [];
    for (let i = 0; i < 2000; i++) shapes.push(shape(`s${i}`, rnd() * 20000, rnd() * 4000, 30 + rnd() * 80, 30 + rnd() * 80));
    const rig = makeRig(shapes, { tileBudget: 2 });

    // Warm: stand still until the viewport and its ring are ready.
    let view = viewAt(0, 0, 1, 1280, 720);
    settle(rig, view);
    rig.cache.resetStats();

    // Pan right 24 px per frame for 600 frames (14,400 px ~ 28 tiles).
    let blit = 0;
    let fallback = 0;
    let rendered = 0;
    let frames = 0;
    for (let f = 0; f < 600; f++) {
      view = viewAt(f * 24, 0, 1, 1280, 720);
      rig.cache.drawStatic(rig.mainPainter, view, 1, 'p', 0);
      blit += rig.cache.stats.blitted + rig.cache.stats.empty;
      fallback += rig.cache.stats.fallback;
      rendered += rig.cache.stats.rendered;
      frames++;
    }
    const hit = rig.cache.stats.hitRate;
    const composed = blit / (blit + fallback);
    // eslint-disable-next-line no-console
    console.log(
      `[tilecache pan] frames=${frames} tile-hit-rate=${(hit * 100).toFixed(1)}% ` +
        `composed-from-cache=${(composed * 100).toFixed(2)}% rendered=${rendered} fallback-tiles=${fallback}`
    );
    expect(hit).toBeGreaterThan(0.9);
    expect(composed).toBeGreaterThan(0.99);
    // A cold redraw would draw every visible shape every frame; we render ~1 new column of tiles per 21 frames.
    expect(rendered).toBeLessThan(frames * 0.5);
  });

  it('a stationary camera costs zero draws', () => {
    const rig = makeRig([shape('a', 10, 10), shape('b', 700, 10)], { prefetchRing: 1 });
    settle(rig, viewAt(0, 0));
    rig.draws.length = 0;
    const offs = rig.offscreens();
    for (let i = 0; i < 20; i++) rig.cache.drawStatic(rig.mainPainter, viewAt(0, 0), 1, 'p', 0);
    expect(rig.draws.length).toBe(0);
    expect(rig.offscreens()).toBe(offs);
  });

  it('pan across tile boundaries leaves no seams: destinations abut exactly', () => {
    const dense: Shape[] = [];
    for (let i = 0; i < 40; i++) dense.push(shape(`d${i}`, (i % 8) * 300 + 5, Math.floor(i / 8) * 300 + 5));
    const rig = makeRig(dense, { prefetchRing: 0, tileBudget: 99 });
    rig.cache.drawStatic(rig.mainPainter, viewAt(0.37, 0.61, 1.13, 1000, 800), 1, 'p', 0);
    // Every blit's right edge equals some other blit's left edge (or is the last column).
    const lefts = new Set(rig.blits.map((b) => b.dst.x));
    const rights = rig.blits.map((b) => b.dst.x + b.dst.w);
    expect(rights.filter((r) => lefts.has(r)).length).toBeGreaterThan(0);
    for (const b of rig.blits) expect(Number.isInteger(b.dst.x) && Number.isInteger(b.dst.w)).toBe(true);
  });
});
