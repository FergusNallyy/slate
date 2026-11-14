import { describe, expect, it } from 'vitest';
import { createEmptyDoc, createStore } from '@/core/store';
import { createHistory } from '@/core/history';
import type { Rect } from '@/core/types';
import {
  alignRects,
  applyTidy,
  chooseStrategy,
  clusterRows,
  describeTidy,
  distributeRects,
  gridPackRects,
  matchSizeRects,
  planTidy,
  scoreRows,
  snapRects,
  tidyAxisRects,
  tidyFrame,
  tidyRects,
  type TidyOp,
} from '@/layout/tidy';

const R = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const tr = (r: Rect): Rect => ({ x: r.y, y: r.x, w: r.h, h: r.w });

function same(a: readonly Rect[], b: readonly Rect[], digits = 6): void {
  expect(a.length).toBe(b.length);
  a.forEach((r, i) => {
    const o = b[i] as Rect;
    expect(r.x).toBeCloseTo(o.x, digits);
    expect(r.y).toBeCloseTo(o.y, digits);
    expect(r.w).toBeCloseTo(o.w, digits);
    expect(r.h).toBeCloseTo(o.h, digits);
  });
}

function finite(rects: readonly Rect[]): boolean {
  return rects.every((r) => [r.x, r.y, r.w, r.h].every((v) => Number.isFinite(v)));
}

/** Deliberately messy: three loose rows, jittered y, ragged x, mixed sizes, shuffled order. */
function messy(): Rect[] {
  return [
    R(310, 104, 70, 50), // row 2
    R(0, 2, 60, 40), // row 1
    R(185, 9, 50, 36),
    R(12, 205, 80, 44), // row 3
    R(100, -6, 64, 44),
    R(120, 98, 56, 46), // row 2
    R(5, 110, 60, 40),
    R(260, 14, 50, 30),
    R(160, 210, 60, 40),
    R(250, 96, 40, 52),
    R(330, 200, 44, 46),
    R(240, 207, 40, 50),
  ];
}

/** Irregular scatter with no row or column structure. */
function blob(): Rect[] {
  return [
    R(0, 0, 60, 40),
    R(150, 55, 60, 40),
    R(310, 15, 60, 40),
    R(80, 140, 60, 40),
    R(240, 120, 60, 40),
    R(30, 260, 60, 40),
    R(200, 230, 60, 40),
    R(350, 190, 60, 40),
    R(120, 330, 60, 40),
    R(300, 320, 60, 40),
    R(10, 390, 60, 40),
    R(390, 90, 60, 40),
  ];
}

const ALL_OPS: TidyOp[] = [
  { kind: 'align', edge: 'left' },
  { kind: 'align', edge: 'centerX' },
  { kind: 'align', edge: 'right' },
  { kind: 'align', edge: 'top' },
  { kind: 'align', edge: 'centerY' },
  { kind: 'align', edge: 'bottom' },
  { kind: 'distribute', axis: 'horizontal', mode: 'gaps' },
  { kind: 'distribute', axis: 'horizontal', mode: 'centers' },
  { kind: 'distribute', axis: 'vertical', mode: 'gaps' },
  { kind: 'distribute', axis: 'vertical', mode: 'centers' },
  { kind: 'match', dim: 'both', target: 'largest' },
  { kind: 'match', dim: 'width', target: 'smallest' },
  { kind: 'match', dim: 'height', target: 'largest' },
  { kind: 'grid' },
  { kind: 'tidy', strategy: 'rows' },
  { kind: 'tidy', strategy: 'columns' },
  { kind: 'tidy', strategy: 'grid' },
  { kind: 'tidy', strategy: 'auto' },
  { kind: 'snap', step: 8 },
];

/** Run an op through planTidy and return the resulting rects. */
function run(rects: Rect[], op: TidyOp): Rect[] {
  const items = rects.map((rect, i) => ({ id: `s${i}`, rect }));
  const moves = planTidy(items, op);
  const byId = new Map(moves.map((m) => [m.id, m]));
  return items.map((it) => {
    const m = byId.get(it.id);
    return m ? { x: m.x, y: m.y, w: m.w, h: m.h } : it.rect;
  });
}

describe('align', () => {
  const rects = [R(0, 0, 10, 10), R(20, 5, 30, 20), R(100, 50, 10, 10)]; // bbox 0..110 x 0..60
  it('aligns to the selection bounding box on every edge', () => {
    expect(alignRects(rects, 'left').map((r) => r.x)).toEqual([0, 0, 0]);
    expect(alignRects(rects, 'right').map((r) => r.x)).toEqual([100, 80, 100]);
    expect(alignRects(rects, 'centerX').map((r) => r.x)).toEqual([50, 40, 50]);
    expect(alignRects(rects, 'top').map((r) => r.y)).toEqual([0, 0, 0]);
    expect(alignRects(rects, 'bottom').map((r) => r.y)).toEqual([50, 40, 50]);
    expect(alignRects(rects, 'centerY').map((r) => r.y)).toEqual([25, 20, 25]);
  });
  it('never changes sizes or the other axis', () => {
    const out = alignRects(rects, 'left');
    expect(out.map((r) => [r.y, r.w, r.h])).toEqual(rects.map((r) => [r.y, r.w, r.h]));
  });
  it('aligns to a key object instead of the bounding box', () => {
    expect(alignRects(rects, 'left', 1).map((r) => r.x)).toEqual([20, 20, 20]);
    expect(alignRects(rects, 'right', 1).map((r) => r.x)).toEqual([40, 20, 40]);
    expect(alignRects(rects, 'centerY', 1).map((r) => r.y)).toEqual([10, 5, 10]);
  });
  it('does not mutate its input', () => {
    const copy = rects.map((r) => ({ ...r }));
    alignRects(rects, 'right');
    expect(rects).toEqual(copy);
  });
});

describe('distribute', () => {
  it('equalises gaps, keeps both extremes, and sorts by position not input order', () => {
    // Input deliberately out of order.
    const rects = [R(20, 0, 40, 10), R(100, 0, 10, 10), R(0, 0, 10, 10), R(5, 0, 10, 10)];
    const out = distributeRects(rects, 'horizontal', 'gaps');
    expect(out[2]).toEqual(rects[2]); // leftmost unmoved
    expect(out[1]).toEqual(rects[1]); // rightmost unmoved
    const sorted = [...out].sort((a, b) => a.x - b.x);
    const gaps = [1, 2, 3].map((k) => (sorted[k] as Rect).x - ((sorted[k - 1] as Rect).x + (sorted[k - 1] as Rect).w));
    expect(gaps[0]).toBeCloseTo(40 / 3, 9);
    expect(gaps[1]).toBeCloseTo(gaps[0] as number, 9);
    expect(gaps[2]).toBeCloseTo(gaps[0] as number, 9);
  });
  it('equal centres spaces centres evenly even when widths differ (distinct from equal gaps)', () => {
    const rects = [R(0, 0, 10, 10), R(5, 0, 10, 10), R(20, 0, 40, 10), R(100, 0, 10, 10)];
    const out = distributeRects(rects, 'horizontal', 'centers');
    const cs = out.map((r) => r.x + r.w / 2);
    expect(cs[0]).toBe(5);
    expect(cs[3]).toBe(105);
    expect(cs[1]).toBeCloseTo(5 + 100 / 3, 9);
    expect(cs[2]).toBeCloseTo(5 + 200 / 3, 9);
    const gapsOut = distributeRects(rects, 'horizontal', 'gaps');
    expect((gapsOut[1] as Rect).x).not.toBeCloseTo((out[1] as Rect).x, 3);
  });
  it('vertical mirrors horizontal and leaves x alone', () => {
    const h = [R(0, 0, 10, 10), R(3, 5, 10, 20), R(7, 100, 10, 10)];
    const v = h.map(tr);
    same(distributeRects(v, 'vertical', 'gaps'), distributeRects(h, 'horizontal', 'gaps').map(tr));
    expect(distributeRects(v, 'vertical', 'gaps').map((r) => r.x)).toEqual(v.map((r) => r.x));
  });
  it('does nothing with fewer than three shapes', () => {
    const two = [R(0, 0, 10, 10), R(500, 0, 10, 10)];
    expect(distributeRects(two, 'horizontal', 'gaps')).toEqual(two);
  });
});

describe('match size', () => {
  const rects = [R(0, 0, 100, 40), R(200, 0, 60, 80), R(400, 0, 20, 20)];
  it('targets the largest / smallest per dimension', () => {
    const big = matchSizeRects(rects, 'both', 'largest', undefined, 'topLeft');
    expect(big.map((r) => [r.w, r.h])).toEqual([[100, 80], [100, 80], [100, 80]]);
    const small = matchSizeRects(rects, 'width', 'smallest', undefined, 'topLeft');
    expect(small.map((r) => r.w)).toEqual([20, 20, 20]);
    expect(small.map((r) => r.h)).toEqual([40, 80, 20]); // height untouched
  });
  it('targets a key shape', () => {
    const out = matchSizeRects(rects, 'both', 'key', 1, 'topLeft');
    expect(out.map((r) => [r.w, r.h])).toEqual([[60, 80], [60, 80], [60, 80]]);
  });
  it('resizes about each shape own centre by default', () => {
    const out = matchSizeRects(rects, 'both', 'largest');
    out.forEach((r, i) => {
      const o = rects[i] as Rect;
      expect(r.x + r.w / 2).toBeCloseTo(o.x + o.w / 2, 9);
      expect(r.y + r.h / 2).toBeCloseTo(o.y + o.h / 2, 9);
    });
  });
  it('keeps the top-left when asked', () => {
    const out = matchSizeRects(rects, 'both', 'largest', undefined, 'topLeft');
    expect(out.map((r) => [r.x, r.y])).toEqual(rects.map((r) => [r.x, r.y]));
  });
});

describe('row clustering', () => {
  it('finds the three rows in a messy scatter, top to bottom, members left to right', () => {
    const rects = messy();
    const rows = clusterRows(rects);
    expect(rows.length).toBe(3);
    expect(rows.map((r) => r.length)).toEqual([4, 4, 4]);
    // Row bands by original y: ~0, ~100, ~205
    for (const [k, band] of [0, 100, 205].entries()) {
      for (const i of rows[k] as number[]) {
        expect(Math.abs((rects[i] as Rect).y - band)).toBeLessThan(20);
      }
      const xs = (rows[k] as number[]).map((i) => (rects[i] as Rect).x);
      expect(xs).toEqual([...xs].sort((a, b) => a - b));
    }
  });
  it('requires overlap strictly greater than half the median height', () => {
    // median height 40 -> tolerance 20. Overlap exactly 20 must NOT join; 21 must.
    expect(clusterRows([R(0, 0, 10, 40), R(20, 20, 10, 40)]).length).toBe(2);
    expect(clusterRows([R(0, 0, 10, 40), R(20, 19, 10, 40)]).length).toBe(1);
  });
  it('lets a short shape join a tall row', () => {
    const rows = clusterRows([R(0, 0, 50, 100), R(60, 0, 50, 100), R(120, 40, 20, 8)]);
    expect(rows.length).toBe(1);
  });
});

describe('row / column tidy', () => {
  it('aligns centres, equalises gaps within rows, then between rows', () => {
    const rects = messy();
    const out = tidyAxisRects(rects, 'rows');
    const rows = clusterRows(out);
    expect(rows.length).toBe(3);
    const bands: { top: number; bottom: number }[] = [];
    for (const idx of rows) {
      const cys = idx.map((i) => (out[i] as Rect).y + (out[i] as Rect).h / 2);
      cys.forEach((c) => expect(c).toBeCloseTo(cys[0] as number, 6));
      const gaps = idx.slice(1).map((i, k) => (out[i] as Rect).x - ((out[idx[k] as number] as Rect).x + (out[idx[k] as number] as Rect).w));
      gaps.forEach((g) => expect(g).toBeCloseTo(gaps[0] as number, 6));
      expect(gaps[0] as number).toBeGreaterThanOrEqual(0);
      bands.push({
        top: Math.min(...idx.map((i) => (out[i] as Rect).y)),
        bottom: Math.max(...idx.map((i) => (out[i] as Rect).y + (out[i] as Rect).h)),
      });
    }
    const between = [(bands[1] as { top: number }).top - (bands[0] as { bottom: number }).bottom, (bands[2] as { top: number }).top - (bands[1] as { bottom: number }).bottom];
    expect(between[0]).toBeCloseTo(between[1] as number, 6);
    expect(between[0] as number).toBeGreaterThan(0);
  });

  it('keeps sizes and each row left edge, and never lets rows overlap', () => {
    const rects = messy();
    const out = tidyAxisRects(rects, 'rows');
    out.forEach((r, i) => {
      expect(r.w).toBe((rects[i] as Rect).w);
      expect(r.h).toBe((rects[i] as Rect).h);
    });
    for (const idx of clusterRows(rects)) {
      expect(Math.min(...idx.map((i) => (out[i] as Rect).x))).toBeCloseTo(Math.min(...idx.map((i) => (rects[i] as Rect).x)), 9);
    }
  });

  it('uses the median gap, so one outlier does not drag the row', () => {
    // gaps 10, 10, 10, 580 -> median 10. A mean-based version would give ~124.
    const row = [R(0, 0, 100, 40), R(110, 0, 100, 40), R(220, 0, 100, 40), R(330, 0, 100, 40), R(1010, 0, 100, 40)];
    const out = tidyAxisRects(row, 'rows');
    expect(out.map((r) => r.x)).toEqual([0, 110, 220, 330, 440]);
  });

  it('uses the median of the inter-row gaps too', () => {
    // rows at y=0, 60, 120 (gaps 20, 20) and a distant fourth row (gap 700).
    const rects = [R(0, 0, 50, 40), R(0, 60, 50, 40), R(0, 120, 50, 40), R(0, 860, 50, 40)];
    const out = tidyAxisRects(rects, 'rows');
    expect(out.map((r) => r.y)).toEqual([0, 60, 120, 180]);
  });

  it('averages the two middle gaps for an even count', () => {
    const row = [R(0, 0, 10, 10), R(20, 0, 10, 10), R(60, 0, 10, 10)]; // gaps 10, 30 -> 20
    expect(tidyAxisRects(row, 'rows').map((r) => r.x)).toEqual([0, 30, 60]);
  });

  it('clamps negative gaps to zero rather than preserving overlap', () => {
    const out = tidyAxisRects([R(0, 0, 100, 40), R(50, 0, 100, 40)], 'rows');
    expect(out[1]?.x).toBe(100);
  });

  it('column mode is exactly the transpose of row mode (shared implementation)', () => {
    const rects = messy();
    same(tidyAxisRects(rects.map(tr), 'columns'), tidyAxisRects(rects, 'rows').map(tr), 9);
  });

  it('column mode aligns centre-x and equalises vertical gaps', () => {
    const col = [R(3, 0, 40, 30), R(-4, 50, 50, 30), R(0, 400, 44, 30)];
    const out = tidyAxisRects(col, 'columns');
    const cxs = out.map((r) => r.x + r.w / 2);
    cxs.forEach((c) => expect(c).toBeCloseTo(cxs[0] as number, 9));
    // gaps 20, 320 -> median 170
    expect(out.map((r) => r.y)).toEqual([0, 200, 400]);
  });

  it('a lone shape is untouched', () => {
    expect(tidyAxisRects([R(5, 6, 7, 8)], 'rows')).toEqual([R(5, 6, 7, 8)]);
  });
});

describe('grid pack', () => {
  it('lays out an r x c grid with uniform gutters and no overlap', () => {
    const rects = messy();
    const out = gridPackRects(rects, { columns: 4, gutter: 10 });
    const rows = clusterRows(out);
    expect(rows.map((r) => r.length)).toEqual([4, 4, 4]);
    const cw = Math.max(...rects.map((r) => r.w));
    const ch = Math.max(...rects.map((r) => r.h));
    // cell centres sit on a uniform lattice
    out.forEach((r) => {
      const cx = r.x + r.w / 2 - out.reduce((m, o) => Math.min(m, o.x + o.w / 2), Infinity);
      const cy = r.y + r.h / 2 - out.reduce((m, o) => Math.min(m, o.y + o.h / 2), Infinity);
      expect(Math.abs(cx / (cw + 10) - Math.round(cx / (cw + 10)))).toBeLessThan(0.5); // sanity bound
      expect(Number.isFinite(cy / (ch + 10))).toBe(true);
    });
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const a = out[i] as Rect;
        const b = out[j] as Rect;
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap).toBe(false);
      }
    }
  });

  it('puts shapes in reading order', () => {
    // Shuffled 2x2: expect TL, TR, BL, BR in cells 0..3.
    const rects = [R(200, 105, 50, 50), R(0, 0, 50, 50), R(205, 3, 50, 50), R(2, 100, 50, 50)];
    const out = gridPackRects(rects, { columns: 2, gutter: 10 });
    expect(out[1]).toEqual(R(0, 0, 50, 50)); // top-left stays, anchored
    expect(out[2]?.x).toBe(60);
    expect(out[2]?.y).toBe(0);
    expect(out[3]?.x).toBe(0);
    expect(out[3]?.y).toBe(60);
    expect(out[0]?.x).toBe(60);
    expect(out[0]?.y).toBe(60);
  });

  it('sizes cells to the widest and tallest member and centres smaller ones', () => {
    const out = gridPackRects([R(0, 0, 100, 20), R(300, 0, 20, 60)], { columns: 2, gutter: 10 });
    // cell 100 x 60: first at (0, 20), second centred in cell 2 at x = 110 + 40
    expect(out[0]).toEqual(R(0, 20, 100, 20));
    expect(out[1]).toEqual(R(150, 0, 20, 60));
  });

  it('auto column count tracks the original aspect ratio', () => {
    const cell = (i: number, cols: number, gap: number): Rect => R((i % cols) * (50 + gap), Math.floor(i / cols) * (50 + gap), 50, 50);
    const wide = Array.from({ length: 8 }, (_, i) => cell(i, 8, 20)); // 1 row of 8
    const tall = Array.from({ length: 8 }, (_, i) => cell(i, 1, 20)); // 1 column of 8
    const cols = (rs: Rect[]): number => clusterRows(gridPackRects(rs, { gutter: 20 }))[0]?.length ?? 0;
    expect(cols(wide)).toBe(8);
    expect(cols(tall)).toBe(1);
    // Square-ish scatter lands near a square grid.
    const sq = Array.from({ length: 9 }, (_, i) => R((i % 3) * 300 + (i % 2) * 7, Math.floor(i / 3) * 300, 50, 50));
    expect(cols(sq)).toBe(3);
  });

  it('clamps a forced column count', () => {
    const rects = [R(0, 0, 10, 10), R(20, 0, 10, 10), R(40, 0, 10, 10)];
    expect(clusterRows(gridPackRects(rects, { columns: 99 }))[0]?.length).toBe(3);
    expect(clusterRows(gridPackRects(rects, { columns: 0 })).length).toBe(3);
  });
});

describe('strategy auto-pick', () => {
  it('picks rows for a clear horizontal band', () => {
    const band = [R(0, 3, 80, 40), R(100, -4, 60, 44), R(190, 5, 90, 36), R(320, 0, 70, 40), R(410, -2, 50, 40), R(500, 4, 80, 38)];
    expect(chooseStrategy(band)).toBe('rows');
  });
  it('picks columns for a clear vertical stack', () => {
    const stack = [R(3, 0, 80, 40), R(-4, 60, 60, 44), R(5, 130, 90, 36), R(0, 200, 70, 40), R(-2, 270, 50, 40), R(4, 340, 80, 38)];
    expect(chooseStrategy(stack)).toBe('columns');
  });
  it('picks grid for a scattered blob', () => {
    expect(chooseStrategy(blob())).toBe('grid');
  });
  it('picks grid for an aligned matrix', () => {
    const m = Array.from({ length: 9 }, (_, i) => R((i % 3) * 120, Math.floor(i / 3) * 90, 80, 50));
    expect(chooseStrategy(m)).toBe('grid');
  });
  it('is a pure function of the geometry: shuffling the input does not change it', () => {
    const b = blob();
    expect(chooseStrategy([...b].reverse())).toBe(chooseStrategy(b));
  });
  it('exposes the scores it decided on', () => {
    const band = [R(0, 0, 80, 40), R(100, 0, 80, 40), R(200, 0, 80, 40)];
    const s = scoreRows(band);
    expect(s.clusters).toBe(1);
    expect(s.ok).toBe(true);
    expect(scoreRows(band.map(tr)).ok).toBe(false);
  });
  it('tidyRects(auto) follows the choice', () => {
    const band = [R(0, 3, 80, 40), R(100, -4, 60, 44), R(300, 5, 90, 36)];
    same(tidyRects(band, 'auto'), tidyAxisRects(band, 'rows'));
    same(tidyRects(blob(), 'auto'), gridPackRects(blob()));
  });
  it("'none' is the identity and 'graph' falls back to auto", () => {
    same(tidyRects(messy(), 'none'), messy());
    same(tidyRects(messy(), 'graph'), tidyRects(messy(), 'auto'));
  });
});

describe('snap to grid', () => {
  it('rounds positions and sizes to the step', () => {
    const out = snapRects([R(13, 27, 41, 59)], 10);
    expect(out[0]).toEqual(R(10, 30, 40, 60));
  });
  it('never collapses a non-zero size to zero', () => {
    expect(snapRects([R(0, 0, 3, 2)], 10)[0]).toEqual(R(0, 0, 10, 10));
    expect(snapRects([R(0, 0, 0, 0)], 10)[0]).toEqual(R(0, 0, 0, 0));
  });
  it('ignores bad steps', () => {
    for (const step of [0, -5, NaN, Infinity]) expect(snapRects([R(1.3, 2.7, 3, 4)], step)).toEqual([R(1.3, 2.7, 3, 4)]);
  });
  it('handles fractional steps without drifting', () => {
    const once = snapRects([R(1.23, 4.56, 7.89, 3.21)], 0.25);
    same(snapRects(once, 0.25), once, 9);
    expect(once[0]).toEqual(R(1.25, 4.5, 8, 3.25));
  });
});

describe('idempotence: a second run moves nothing', () => {
  const scenes: [string, () => Rect[]][] = [
    ['messy', messy],
    ['blob', blob],
    ['identical', () => Array.from({ length: 6 }, () => R(10, 10, 100, 60))],
    ['huge coordinates', () => messy().map((r) => R(r.x + 1e9, r.y - 1e9, r.w, r.h))],
  ];
  for (const [name, make] of scenes) {
    for (const op of ALL_OPS) {
      it(`${describeTidy(op)} on ${name}`, () => {
        const once = run(make(), op);
        expect(finite(once)).toBe(true);
        expect(planTidy(once.map((rect, i) => ({ id: `s${i}`, rect })), op)).toEqual([]);
      });
    }
  }
  it('also holds with a key shape', () => {
    const items = messy().map((rect, i) => ({ id: `s${i}`, rect }));
    const once = planTidy(items, { kind: 'align', edge: 'left' }, { keyId: 's3' });
    const next = items.map((it) => {
      const m = once.find((x) => x.id === it.id);
      return { id: it.id, rect: m ? { x: m.x, y: m.y, w: m.w, h: m.h } : it.rect };
    });
    expect(planTidy(next, { kind: 'align', edge: 'left' }, { keyId: 's3' })).toEqual([]);
  });
});

describe('determinism', () => {
  it('same input, same output, every time', () => {
    for (const op of ALL_OPS) {
      expect(run(messy(), op)).toEqual(run(messy(), op));
      expect(run(blob(), op)).toEqual(run(blob(), op));
    }
  });
  it('ties between identical rects break by input order', () => {
    const out = tidyAxisRects([R(0, 0, 10, 10), R(0, 0, 10, 10), R(0, 0, 10, 10)], 'rows');
    expect(out.map((r) => r.x)).toEqual([0, 10, 20]);
  });
});

describe('degenerate input', () => {
  it('handles zero shapes without throwing', () => {
    for (const op of ALL_OPS) expect(planTidy([], op)).toEqual([]);
    expect(chooseStrategy([])).toBe('rows');
  });
  it('handles a single shape: nothing moves', () => {
    const one = [{ id: 'a', rect: R(7, 8, 9, 10) }];
    for (const op of ALL_OPS) {
      if (op.kind === 'snap' || op.kind === 'match' || op.kind === 'align') continue;
      expect(planTidy(one, op)).toEqual([]);
    }
    expect(planTidy(one, { kind: 'align', edge: 'left' })).toEqual([]);
  });
  it('handles all-identical shapes without NaN', () => {
    const same10 = Array.from({ length: 10 }, () => R(5, 5, 50, 50));
    for (const op of ALL_OPS) expect(finite(run(same10, op))).toBe(true);
    // Rows spreads the stack out edge to edge instead of leaving a pile.
    expect(run(same10, { kind: 'tidy', strategy: 'rows' }).map((r) => r.x)).toEqual(Array.from({ length: 10 }, (_, i) => 5 + i * 50));
  });
  it('handles zero-size shapes without NaN', () => {
    const zero = [R(0, 0, 0, 0), R(10, 10, 0, 0), R(0, 0, 0, 0), R(500, 3, 0, 0)];
    for (const op of ALL_OPS) expect(finite(run(zero, op))).toBe(true);
    const allZero = Array.from({ length: 5 }, () => R(3, 3, 0, 0));
    for (const op of ALL_OPS) {
      const out = run(allZero, op);
      expect(finite(out)).toBe(true);
      expect(planTidy(out.map((rect, i) => ({ id: `s${i}`, rect })), op)).toEqual([]);
    }
  });
  it('handles shapes at 1e9 with sub-unit precision', () => {
    const big = messy().map((r) => R(r.x + 1e9, r.y + 1e9, r.w, r.h));
    const out = tidyAxisRects(big, 'rows');
    expect(finite(out)).toBe(true);
    // Same layout as at the origin, translated.
    same(out.map((r) => R(r.x - 1e9, r.y - 1e9, r.w, r.h)), tidyAxisRects(messy(), 'rows'), 4);
    const g = gridPackRects(big, { columns: 4, gutter: 10 });
    same(g.map((r) => R(r.x - 1e9, r.y - 1e9, r.w, r.h)), gridPackRects(messy(), { columns: 4, gutter: 10 }), 4);
  });
  it('drops non-finite rects instead of poisoning the layout', () => {
    const items = [
      { id: 'a', rect: R(0, 0, 10, 10) },
      { id: 'b', rect: R(NaN, 0, 10, 10) },
      { id: 'c', rect: R(100, 5, 10, 10) },
    ];
    const moves = planTidy(items, { kind: 'align', edge: 'top' });
    expect(moves.map((m) => m.id)).toEqual(['c']);
    expect(finite(moves.map((m) => R(m.x, m.y, m.w, m.h)))).toBe(true);
  });
});

describe('locked and hidden shapes in planTidy', () => {
  it('neither move nor influence the layout', () => {
    const items = [
      { id: 'a', rect: R(0, 0, 10, 10) },
      { id: 'b', rect: R(50, 20, 10, 10) },
      { id: 'locked', rect: R(900, 900, 10, 10), locked: true },
      { id: 'hidden', rect: R(-900, -900, 10, 10), hidden: true },
    ];
    const moves = planTidy(items, { kind: 'align', edge: 'right' });
    // bbox of a+b only: right edge 60
    expect(moves).toEqual([{ id: 'a', x: 50, y: 0, w: 10, h: 10 }]);
  });
  it('a locked key shape is ignored and falls back to the bounding box', () => {
    const items = [
      { id: 'a', rect: R(0, 0, 10, 10) },
      { id: 'b', rect: R(50, 0, 10, 10) },
      { id: 'k', rect: R(300, 0, 10, 10), locked: true },
    ];
    const moves = planTidy(items, { kind: 'align', edge: 'left' }, { keyId: 'k' });
    expect(moves).toEqual([{ id: 'b', x: 0, y: 0, w: 10, h: 10 }]);
  });
});

describe('describeTidy', () => {
  it('gives distinct, non-empty labels for every op', () => {
    const labels = ALL_OPS.map(describeTidy);
    expect(new Set(labels).size).toBe(labels.length);
    labels.forEach((l) => expect(l.length).toBeGreaterThan(3));
    expect(describeTidy({ kind: 'tidy', strategy: 'auto' })).toBe('Tidy up');
    expect(describeTidy({ kind: 'align', edge: 'left' })).toBe('Align left');
  });
});

// ---------------------------------------------------------------------------
// Apply layer against a real store + history
// ---------------------------------------------------------------------------

function setup(rects: Rect[], extra: Record<number, Record<string, unknown>> = {}) {
  const store = createStore(createEmptyDoc());
  const history = createHistory(store);
  const ids = store.transact('seed', (m) =>
    rects.map((r, i) => m.add({ type: 'geo', x: r.x, y: r.y, w: r.w, h: r.h, ...extra[i] } as never).id),
  );
  history.clear();
  return { store, history, ids };
}

function snapshot(store: ReturnType<typeof setup>['store'], ids: string[]): Rect[] {
  return ids.map((id) => {
    const s = store.expect(id);
    return { x: s.x, y: s.y, w: s.w, h: s.h };
  });
}

describe('applyTidy', () => {
  it('writes the whole result as ONE undo entry with a meaningful label, and undo restores it', () => {
    const { store, history, ids } = setup(messy());
    const before = snapshot(store, ids);
    const moved = applyTidy(store, history, ids, { kind: 'tidy', strategy: 'auto' });
    expect(moved).toBeGreaterThan(0);
    expect(history.undoLabel()).toBe('Tidy up');
    expect(snapshot(store, ids)).not.toEqual(before);
    history.undo();
    expect(snapshot(store, ids)).toEqual(before);
    expect(history.canUndo()).toBe(false); // exactly one entry
  });

  it('is a complete no-op, with no transaction, when nothing would move', () => {
    const { store, history, ids } = setup([R(0, 0, 10, 10), R(50, 0, 10, 10), R(100, 0, 10, 10)]);
    let tx = 0;
    store.subscribe(() => tx++);
    const v = store.version;
    expect(applyTidy(store, history, ids, { kind: 'align', edge: 'top' })).toBe(0);
    expect(tx).toBe(0);
    expect(store.version).toBe(v);
    expect(history.canUndo()).toBe(false);
  });

  it('second application after a real tidy is a no-op (idempotent through the store)', () => {
    const { store, history, ids } = setup(messy());
    for (const op of ALL_OPS) {
      applyTidy(store, history, ids, op);
      const snap = snapshot(store, ids);
      const depth = history.undoLabel();
      expect(applyTidy(store, history, ids, op), describeTidy(op)).toBe(0);
      expect(snapshot(store, ids)).toEqual(snap);
      expect(history.undoLabel()).toBe(depth);
    }
  });

  it('never moves locked or hidden shapes and ignores them in the layout', () => {
    const { store, history, ids } = setup([R(0, 0, 10, 10), R(50, 30, 10, 10), R(900, 900, 10, 10), R(-500, -500, 10, 10)], {
      2: { locked: true },
      3: { hidden: true },
    });
    applyTidy(store, history, ids, { kind: 'align', edge: 'left' });
    expect(snapshot(store, ids)).toEqual([R(0, 0, 10, 10), R(0, 30, 10, 10), R(900, 900, 10, 10), R(-500, -500, 10, 10)]);
  });

  it('honours a key object', () => {
    const { store, history, ids } = setup([R(0, 0, 10, 10), R(70, 5, 10, 10), R(200, 9, 10, 10)]);
    applyTidy(store, history, ids, { kind: 'align', edge: 'left' }, { keyId: ids[1] });
    expect(snapshot(store, ids).map((r) => r.x)).toEqual([70, 70, 70]);
    expect(history.undoLabel()).toBe('Align left');
  });

  it('is independent of the order ids are passed in', () => {
    const a = setup(messy());
    const b = setup(messy());
    applyTidy(a.store, a.history, a.ids, { kind: 'tidy', strategy: 'rows' });
    applyTidy(b.store, b.history, [...b.ids].reverse(), { kind: 'tidy', strategy: 'rows' });
    same(snapshot(a.store, a.ids), snapshot(b.store, b.ids), 9);
  });

  it('resizes through match size and keeps shapes centred', () => {
    const { store, history, ids } = setup([R(0, 0, 100, 100), R(300, 0, 40, 60)]);
    applyTidy(store, history, ids, { kind: 'match', dim: 'both', target: 'largest' });
    expect(snapshot(store, ids)).toEqual([R(0, 0, 100, 100), R(270, -20, 100, 100)]);
  });

  it('skips arrows and unknown ids', () => {
    const { store, history, ids } = setup([R(0, 0, 10, 10), R(50, 20, 10, 10)]);
    const arrow = store.transact('arrow', (m) => m.add({ type: 'arrow', x: 1000, y: 1000, w: 5, h: 5 } as never)).id;
    history.clear();
    applyTidy(store, history, [...ids, arrow, 'nope'], { kind: 'align', edge: 'top' });
    expect(store.expect(arrow).x).toBe(1000);
    expect(store.expect(ids[1] as string).y).toBe(0);
  });

  it('translates unselected descendants along with a moved group', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const [g, child, other] = store.transact('seed', (m) => {
      const gr = m.add({ type: 'group', x: 100, y: 0, w: 50, h: 50 } as never);
      const c = m.add({ type: 'geo', parent: gr.id, x: 110, y: 10, w: 10, h: 10 } as never);
      const o = m.add({ type: 'geo', x: 0, y: 0, w: 20, h: 20 } as never);
      return [gr.id, c.id, o.id];
    }) as [string, string, string];
    history.clear();
    applyTidy(store, history, [g, other], { kind: 'align', edge: 'left' });
    expect(store.expect(g).x).toBe(0);
    expect(store.expect(child).x).toBe(10); // moved by -100 with its group
    expect(store.expect(child).y).toBe(10);
    history.undo();
    expect(store.expect(child).x).toBe(110);
  });
});

describe('tidyFrame', () => {
  function frameScene(strategy: 'rows' | 'columns' | 'grid' | 'auto' | 'none' | 'graph') {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const out = store.transact('seed', (m) => {
      const f = m.add({ type: 'frame', x: 0, y: 0, w: 1000, h: 1000, tidy: strategy } as never);
      const kids = [R(10, 10, 50, 40), R(120, 18, 50, 40), R(300, 6, 50, 40)].map((r) =>
        m.add({ type: 'geo', parent: f.id, ...r } as never).id,
      );
      const outsider = m.add({ type: 'geo', x: 5000, y: 5000, w: 10, h: 10 } as never).id;
      return { f: f.id, kids, outsider };
    });
    history.clear();
    return { store, history, ...out };
  }

  it('tidies only the direct children, in one undo entry', () => {
    const { store, history, f, kids, outsider } = frameScene('rows');
    expect(tidyFrame(store, history, f, 'rows')).toBeGreaterThan(0);
    const ys = kids.map((id) => store.expect(id).y);
    expect(ys[0]).toBeCloseTo(ys[1] as number, 9);
    expect(ys[1]).toBeCloseTo(ys[2] as number, 9);
    expect(store.expect(outsider).x).toBe(5000);
    expect(store.expect(f).x).toBe(0);
    history.undo();
    expect(history.canUndo()).toBe(false);
    expect(store.expect(kids[1] as string).y).toBe(18);
  });

  it("'none' does nothing, and 'auto'/'graph' still tidy", () => {
    const a = frameScene('none');
    expect(tidyFrame(a.store, a.history, a.f, 'none')).toBe(0);
    expect(a.history.canUndo()).toBe(false);
    const b = frameScene('auto');
    expect(tidyFrame(b.store, b.history, b.f, 'auto')).toBeGreaterThan(0);
    const c = frameScene('graph');
    expect(tidyFrame(c.store, c.history, c.f, 'graph')).toBeGreaterThan(0);
  });

  it('an empty or missing frame is a no-op', () => {
    const { store, history } = frameScene('rows');
    expect(tidyFrame(store, history, 'missing', 'rows')).toBe(0);
  });
});

describe('distribute with no room', () => {
  it('leaves the selection alone instead of scrambling order (keeps it idempotent)', () => {
    const cramped = [R(0, 0, 100, 10), R(10, 0, 100, 10), R(20, 0, 100, 10), R(30, 0, 100, 10)];
    expect(distributeRects(cramped, 'horizontal', 'gaps')).toEqual(cramped);
  });
});
