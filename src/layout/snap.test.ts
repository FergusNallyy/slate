import { describe, it, expect } from 'vitest';
import type { Rect } from '@/core/types';
import {
  computeSnap,
  createSnapResult,
  snapLineEnd,
  snapRotation,
  DEFAULT_THRESHOLD_PX,
  type SnapOptions,
} from './snap';

const R = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const base: SnapOptions = { scale: 1 };

describe('alignment lines', () => {
  // Candidate: x 100..200 (centre 150), y 300..400 (centre 350). Mover 40x40.
  const cand = R(100, 300, 100, 100);
  // Keep the mover far enough away on the other axis so only one axis snaps.
  const cases: Array<[string, Rect, 'x' | 'y', number, number]> = [
    ['left to left', R(104, 0, 40, 40), 'x', 100, 100],
    ['left to right', R(204, 0, 40, 40), 'x', 200, 200],
    ['centre-x to centre-x', R(133, 0, 40, 40), 'x', 150, 130],
    ['right to left', R(66, 0, 40, 40), 'x', 100, 60],
    ['top to top', R(0, 305, 40, 40), 'y', 300, 300],
    ['centre-y to centre-y', R(0, 333, 40, 40), 'y', 350, 330],
    ['bottom to bottom', R(0, 362, 40, 40), 'y', 400, 360],
  ];
  for (const [name, mover, axis, linePos, expected] of cases) {
    it(`snaps ${name} and emits a guide`, () => {
      const r = computeSnap(mover, [cand], base);
      if (axis === 'x') {
        expect(r.rect.x).toBeCloseTo(expected);
        expect(r.snapX).toBe('object');
        expect(r.snapY).toBeNull();
      } else {
        expect(r.rect.y).toBeCloseTo(expected);
        expect(r.snapY).toBe('object');
      }
      const g = r.guides.find((q) => q.axis === axis && Math.abs(q.pos - linePos) < 1e-9);
      expect(g).toBeDefined();
      expect(g!.kind).toBe('align');
      expect(g!.ref).toBe(0);
    });
  }

  it('guide span covers the mover and every aligned shape', () => {
    const a = R(100, 300, 40, 50);
    const b = R(100, 500, 40, 50);
    const r = computeSnap(R(103, 0, 40, 40), [a, b], base);
    const g = r.guides.find((q) => q.axis === 'x' && q.pos === 100)!;
    expect(g.from).toBe(0);
    expect(g.to).toBe(550);
  });

  it('does not mutate the input rect', () => {
    const m = R(104, 0, 40, 40);
    computeSnap(m, [cand], base);
    expect(m).toEqual(R(104, 0, 40, 40));
  });
});

describe('threshold', () => {
  const cand = R(100, 1000, 100, 100);
  it('snaps exactly at the boundary and not a hair beyond', () => {
    expect(computeSnap(R(100 + DEFAULT_THRESHOLD_PX, 0, 10, 10), [cand], base).snapX).toBe('object');
    expect(computeSnap(R(100 + DEFAULT_THRESHOLD_PX + 0.01, 0, 10, 10), [cand], base).snapX).toBeNull();
  });

  it('is constant in screen px: same world distance snaps zoomed out, not zoomed in', () => {
    const mover = R(100 + 20, 0, 10, 10); // 20 world units off
    expect(computeSnap(mover, [cand], { scale: 0.25 }).snapX).toBe('object'); // tol 32
    expect(computeSnap(mover, [cand], { scale: 4 }).snapX).toBeNull(); // tol 2
    expect(computeSnap(R(101.5, 0, 10, 10), [cand], { scale: 4 }).snapX).toBe('object');
  });

  it('honours a custom thresholdPx', () => {
    expect(computeSnap(R(104, 0, 10, 10), [cand], { scale: 1, thresholdPx: 3 }).snapX).toBeNull();
  });

  it('no snap when candidates are far away', () => {
    const r = computeSnap(R(0, 0, 10, 10), [R(5000, 5000, 10, 10)], base);
    expect(r.snapX).toBeNull();
    expect(r.snapY).toBeNull();
    expect(r.guides).toHaveLength(0);
    expect(r.rect).toEqual(R(0, 0, 10, 10));
  });
});

describe('equal spacing', () => {
  it('between two shapes: centres the mover so both gaps match', () => {
    const a = R(0, 0, 100, 100);
    const b = R(400, 0, 100, 100);
    // space = 400 - 100 - 50 = 250 -> gap 125 -> x = 225. Start 4 off.
    const r = computeSnap(R(229, 10, 50, 50), [a, b], { ...base, objects: false });
    expect(r.snapX).toBe('spacing');
    expect(r.rect.x).toBeCloseTo(225);
    expect(r.badges).toHaveLength(2);
    for (const bd of r.badges) {
      expect(bd.axis).toBe('x');
      expect(bd.value).toBeCloseTo(125);
    }
  });

  it('extending a run to the right matches the existing gap', () => {
    const a = R(0, 0, 100, 100);
    const b = R(150, 0, 100, 100); // gap 50
    const r = computeSnap(R(305, 20, 60, 60), [a, b], { ...base, objects: false });
    expect(r.snapX).toBe('spacing');
    expect(r.rect.x).toBeCloseTo(300);
    expect(r.badges.map((x) => x.value)).toEqual([50, 50]);
  });

  it('extending a run to the left matches the existing gap', () => {
    const a = R(300, 0, 100, 100);
    const b = R(450, 0, 100, 100); // gap 50
    // mover w 60 -> x = 300 - 50 - 60 = 190
    const r = computeSnap(R(186, 20, 60, 60), [a, b], { ...base, objects: false });
    expect(r.snapX).toBe('spacing');
    expect(r.rect.x).toBeCloseTo(190);
    expect(r.badges.every((x) => Math.abs(x.value - 50) < 1e-9)).toBe(true);
  });

  it('works vertically too', () => {
    const a = R(0, 0, 100, 100);
    const b = R(0, 150, 100, 100);
    const r = computeSnap(R(20, 305, 60, 60), [a, b], { ...base, objects: false });
    expect(r.snapY).toBe('spacing');
    expect(r.rect.y).toBeCloseTo(300);
    expect(r.badges[0]!.axis).toBe('y');
  });

  it('ignores shapes that are not in the mover\'s row', () => {
    const a = R(0, 1000, 100, 100);
    const b = R(150, 1000, 100, 100);
    const r = computeSnap(R(305, 0, 60, 60), [a, b], { ...base, objects: false });
    expect(r.snapX).toBeNull();
  });

  it('can be disabled', () => {
    const a = R(0, 0, 100, 100);
    const b = R(150, 0, 100, 100);
    const r = computeSnap(R(305, 20, 60, 60), [a, b], { ...base, objects: false, spacing: false });
    expect(r.snapX).toBeNull();
  });
});

describe('size matching (resize)', () => {
  it('matches width on the right edge and reports the matched shape', () => {
    const cand = R(0, 500, 120, 80);
    const r = computeSnap(R(300, 0, 117, 50), [cand], {
      ...base,
      objects: false,
      resize: { x: 1, y: 0 },
    });
    expect(r.rect.w).toBeCloseTo(120);
    expect(r.rect.x).toBe(300);
    const g = r.guides.find((q) => q.kind === 'size')!;
    expect(g.ref).toBe(0);
    expect(g.axis).toBe('x');
  });

  it('matches height dragging the top edge (box grows upward)', () => {
    const cand = R(500, 0, 40, 90);
    const r = computeSnap(R(0, 100, 50, 86), [cand], {
      ...base,
      objects: false,
      resize: { x: 0, y: -1 },
    });
    expect(r.rect.h).toBeCloseTo(90);
    expect(r.rect.y + r.rect.h).toBeCloseTo(186); // bottom edge fixed
  });

  it('resize snaps only the moving edge to alignment lines', () => {
    const cand = R(200, 900, 100, 100);
    const r = computeSnap(R(0, 0, 195, 50), [cand], { ...base, resize: { x: 1, y: 0 }, sizeMatch: false });
    expect(r.rect.x).toBe(0);
    expect(r.rect.w).toBeCloseTo(200);
  });

  it('never inverts the box', () => {
    const r = computeSnap(R(100, 0, 2, 50), [R(90, 900, 10, 10)], {
      ...base,
      objects: true,
      resize: { x: 1, y: 0 },
    });
    expect(r.rect.w).toBeGreaterThanOrEqual(0);
  });
});

describe('priority', () => {
  it('picks the closest snap per axis, independently', () => {
    const near = R(100, 1000, 0, 10); // x line 100: 4 from the mover's left edge
    const far = R(106, 2000, 0, 10); // x line 106: 2 from it
    const r = computeSnap(R(104, 0, 10, 10), [near, far], base);
    expect(r.rect.x).toBeCloseTo(106);
    // y independent: mover y 0, nothing near in y.
    expect(r.snapY).toBeNull();
  });

  it('resolves X and Y from different candidates', () => {
    const a = R(100, 1000, 0, 0);
    const b = R(1000, 300, 0, 0);
    const r = computeSnap(R(103, 297, 0, 0), [a, b], base);
    expect(r.rect.x).toBeCloseTo(100);
    expect(r.rect.y).toBeCloseTo(300);
    expect(r.guides.find((g) => g.axis === 'x')!.ref).toBe(0);
    expect(r.guides.find((g) => g.axis === 'y')!.ref).toBe(1);
  });

  it('object snap beats grid snap even when the grid is closer', () => {
    // Grid 10: left edge 103 is 3 from grid line 100; the nearest object line
    // (111 vs the mover's right edge at 107) is 4 away. Object still wins.
    const cand = R(111, 1000, 0, 10);
    const r = computeSnap(R(103, 0, 4, 10), [cand], { ...base, gridStep: 10 });
    expect(r.snapX).toBe('object');
    expect(r.rect.x).toBeCloseTo(107);
  });

  it('falls back to the grid when no object is in range', () => {
    const r = computeSnap(R(103, 47, 10, 10), [R(5000, 5000, 10, 10)], { ...base, gridStep: 10 });
    expect(r.snapX).toBe('grid');
    expect(r.rect.x).toBe(100);
    expect(r.rect.y).toBe(50);
    expect(r.guides).toHaveLength(0);
  });

  it('grid snaps size when resizing', () => {
    const r = computeSnap(R(0, 0, 97, 43), [], { ...base, gridStep: 10, resize: { x: 1, y: 1 } });
    expect(r.rect.w).toBe(100);
    expect(r.rect.h).toBe(40);
  });

  it('grid can be toggled off', () => {
    const r = computeSnap(R(103, 47, 10, 10), [], { ...base, gridStep: 0 });
    expect(r.rect).toEqual(R(103, 47, 10, 10));
  });
});

describe('frame snapping', () => {
  it('snaps to the frame centre and edges with kind=frame', () => {
    const frame = R(0, 0, 1000, 600);
    const r = computeSnap(R(475, 3, 40, 40), [], { ...base, frame });
    expect(r.rect.x).toBeCloseTo(480); // centre-x aligned: 480 + 20 = 500
    expect(r.rect.y).toBe(0); // top edge
    const kinds = r.guides.map((g) => g.kind);
    expect(kinds).toContain('frame');
    expect(r.guides.find((g) => g.axis === 'x')!.ref).toBe(-1);
  });
});

describe('suspend', () => {
  it('Ctrl disables grid, object, spacing, size and frame snapping', () => {
    const cands = [R(100, 0, 100, 100), R(250, 0, 100, 100)];
    const m = R(103, 2, 40, 40);
    const r = computeSnap(m, cands, { ...base, suspend: true, gridStep: 10, frame: R(0, 0, 500, 500) });
    expect(r.rect).toEqual(m);
    expect(r.guides).toHaveLength(0);
    expect(r.badges).toHaveLength(0);
    expect(r.snapX).toBeNull();
    expect(snapRotation(0.01, { suspend: true })).toBe(0.01);
    expect(snapLineEnd({ x: 0, y: 0 }, { x: 100, y: 3 }, { suspend: true })).toEqual({ x: 100, y: 3 });
  });
});

describe('angle snap', () => {
  it('snaps rotation to 15 degree multiples within tolerance', () => {
    const d = Math.PI / 180;
    expect(snapRotation(13 * d)).toBeCloseTo(15 * d);
    expect(snapRotation(8 * d)).toBeCloseTo(8 * d); // outside the 5 degree tolerance of 0 and 15
  });

  it('snaps a line end preserving length', () => {
    const end = snapLineEnd({ x: 0, y: 0 }, { x: 100, y: 3 });
    expect(end.y).toBeCloseTo(0, 6);
    expect(end.x).toBeCloseTo(Math.hypot(100, 3), 6);
    const free = snapLineEnd({ x: 0, y: 0 }, { x: 100, y: 12 });
    expect(free).toEqual({ x: 100, y: 12 });
  });
});

describe('performance', () => {
  it('resolves 200 candidates far under a frame budget', () => {
    const cands: Rect[] = [];
    for (let i = 0; i < 200; i++) cands.push(R((i % 20) * 130, Math.floor(i / 20) * 130, 100, 100));
    const out = createSnapResult();
    const mover = R(1303, 515, 60, 60);
    const opts: SnapOptions = { scale: 1, gridStep: 10 };
    for (let i = 0; i < 50; i++) computeSnap(mover, cands, opts, out); // warm up
    const N = 500;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) computeSnap(mover, cands, opts, out);
    const per = (performance.now() - t0) / N;
    expect(per).toBeLessThan(2); // generous ceiling; real cost is a small fraction of a ms
  });

  it('only examines the first maxCandidates', () => {
    const cands: Rect[] = [R(5000, 5000, 1, 1), R(100, 1000, 10, 10)];
    const r = computeSnap(R(102, 0, 10, 10), cands, { ...base, maxCandidates: 1 });
    expect(r.snapX).toBeNull();
  });
});
