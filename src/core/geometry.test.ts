import { describe, it, expect } from 'vitest';
import type { InkPoint, Rect, Shape, Vec } from '@/core/types';
import {
  rectOf,
  rectIntersects,
  rectContains,
  rectContainsPoint,
  rectUnion,
  rectInflate,
  rectCenter,
  boundsOf,
  shapesBounds,
  rotatePoint,
  rotatedBounds,
  toLocal,
  toWorld,
  dist,
  distToSegment,
  distToPolyline,
  pointInPolygon,
  segmentIntersectsRect,
  smoothInk,
  simplify,
  smoothPath,
  strokeOutline,
  clamp,
  lerp,
  snapAngle,
} from './geometry';

function makeShape(overrides: Partial<Shape> = {}): Shape {
  return {
    id: 's1',
    type: 'geo',
    geo: 'rect',
    parent: null,
    index: 'a0',
    x: 10,
    y: 20,
    w: 100,
    h: 50,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    style: {
      stroke: '#000000',
      fill: '#ffffff',
      fillStyle: 'solid',
      strokeWidth: 's',
      dash: 'solid',
      sketchiness: 0,
    },
    label: {
      text: '',
      font: 'sans',
      fontSize: 16,
      bold: false,
      italic: false,
      align: 'center',
      valign: 'middle',
      color: '#000000',
    },
    ...overrides,
  } as Shape;
}

// -- rects --------------------------------------------------------------

describe('rectOf', () => {
  it('normalizes negative width/height', () => {
    expect(rectOf(10, 10, -5, -5)).toEqual({ x: 5, y: 5, w: 5, h: 5 });
  });

  it('passes through already-normalized rects', () => {
    expect(rectOf(1, 2, 3, 4)).toEqual({ x: 1, y: 2, w: 3, h: 4 });
  });
});

describe('rectIntersects', () => {
  it('detects overlap', () => {
    expect(rectIntersects({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 10, h: 10 })).toBe(true);
  });
  it('detects non-overlap', () => {
    expect(rectIntersects({ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 20, w: 10, h: 10 })).toBe(false);
  });
  it('treats touching edges as intersecting', () => {
    expect(rectIntersects({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBe(true);
  });
});

describe('rectContains', () => {
  it('true when fully inside', () => {
    expect(rectContains({ x: 0, y: 0, w: 100, h: 100 }, { x: 10, y: 10, w: 20, h: 20 })).toBe(true);
  });
  it('false when partially outside', () => {
    expect(rectContains({ x: 0, y: 0, w: 100, h: 100 }, { x: 90, y: 90, w: 20, h: 20 })).toBe(false);
  });
  it('true for an identical rect', () => {
    const r = { x: 1, y: 2, w: 3, h: 4 };
    expect(rectContains(r, r)).toBe(true);
  });
});

describe('rectContainsPoint', () => {
  it('includes boundary points', () => {
    const r = { x: 0, y: 0, w: 10, h: 10 };
    expect(rectContainsPoint(r, 0, 0)).toBe(true);
    expect(rectContainsPoint(r, 10, 10)).toBe(true);
    expect(rectContainsPoint(r, 5, 5)).toBe(true);
    expect(rectContainsPoint(r, 11, 5)).toBe(false);
  });
});

describe('rectUnion / boundsOf', () => {
  it('computes the bounding union of two rects', () => {
    const a = { x: 0, y: 0, w: 10, h: 10 };
    const b = { x: 5, y: -5, w: 10, h: 10 };
    expect(rectUnion(a, b)).toEqual({ x: 0, y: -5, w: 15, h: 15 });
  });

  it('boundsOf returns a zero rect for an empty list', () => {
    expect(boundsOf([])).toEqual({ x: 0, y: 0, w: 0, h: 0 });
  });

  it('boundsOf of a single rect returns that rect, not unioned with the origin', () => {
    const r = { x: 1000, y: 1000, w: 10, h: 10 };
    expect(boundsOf([r])).toEqual(r);
  });

  it('boundsOf unions many rects', () => {
    const rects: Rect[] = [
      { x: 0, y: 0, w: 10, h: 10 },
      { x: 100, y: 100, w: 10, h: 10 },
      { x: -50, y: 20, w: 5, h: 5 },
    ];
    expect(boundsOf(rects)).toEqual({ x: -50, y: 0, w: 160, h: 110 });
  });
});

describe('rectInflate', () => {
  it('grows symmetrically', () => {
    expect(rectInflate({ x: 10, y: 10, w: 10, h: 10 }, 5)).toEqual({ x: 5, y: 5, w: 20, h: 20 });
  });
  it('never produces negative width/height when shrinking past zero', () => {
    const r = rectInflate({ x: 0, y: 0, w: 2, h: 2 }, -10);
    expect(r.w).toBeGreaterThanOrEqual(0);
    expect(r.h).toBeGreaterThanOrEqual(0);
  });
});

describe('rectCenter', () => {
  it('computes the midpoint', () => {
    expect(rectCenter({ x: 0, y: 0, w: 10, h: 20 })).toEqual({ x: 5, y: 10 });
  });
});

describe('shapesBounds', () => {
  it('falls back to rotatedBounds when no ShapeUtil is registered', () => {
    // No shape utils are registered in this isolated test (registry lives in
    // src/render/shapes/index.ts and is populated by other agents' work), so
    // this exercises the fallback path exclusively.
    const shape = makeShape({ x: 0, y: 0, w: 10, h: 10, rotation: 0 });
    expect(shapesBounds([shape])).toEqual({ x: 0, y: 0, w: 10, h: 10 });
  });

  it('accounts for rotation in the fallback path', () => {
    const shape = makeShape({ x: 0, y: 0, w: 10, h: 10, rotation: Math.PI / 4 });
    const bounds = shapesBounds([shape]);
    // A 10x10 square rotated 45 degrees has an AABB of side 10*sqrt(2).
    expect(bounds.w).toBeCloseTo(10 * Math.SQRT2, 6);
    expect(bounds.h).toBeCloseTo(10 * Math.SQRT2, 6);
  });

  it('unions bounds across multiple shapes', () => {
    const a = makeShape({ id: 'a', x: 0, y: 0, w: 10, h: 10 });
    const b = makeShape({ id: 'b', x: 100, y: 100, w: 10, h: 10 });
    const bounds = shapesBounds([a, b]);
    expect(bounds).toEqual({ x: 0, y: 0, w: 110, h: 110 });
  });

  it('returns a zero rect and never throws for an empty list', () => {
    expect(() => shapesBounds([])).not.toThrow();
    expect(shapesBounds([])).toEqual({ x: 0, y: 0, w: 0, h: 0 });
  });
});

// -- rotation -------------------------------------------------------------

describe('rotatePoint', () => {
  it('leaves the origin point fixed', () => {
    const origin = { x: 5, y: 5 };
    expect(rotatePoint(origin, origin, Math.PI / 3)).toEqual({ x: 5, y: 5 });
  });

  it('rotates a point 90 degrees clockwise in y-down space', () => {
    // In y-down space, rotating (1, 0) by +90deg clockwise (as seen by a
    // viewer) should land on (0, 1) — "down" becomes "right" rotated away.
    const result = rotatePoint({ x: 1, y: 0 }, { x: 0, y: 0 }, Math.PI / 2);
    expect(result.x).toBeCloseTo(0, 9);
    expect(result.y).toBeCloseTo(1, 9);
  });

  it('a full rotation returns to the start', () => {
    const p = { x: 3, y: 4 };
    const origin = { x: 1, y: 1 };
    const result = rotatePoint(p, origin, Math.PI * 2);
    expect(result.x).toBeCloseTo(p.x, 9);
    expect(result.y).toBeCloseTo(p.y, 9);
  });
});

describe('rotatedBounds', () => {
  it('returns the same rect for zero rotation', () => {
    const r = { x: 1, y: 2, w: 10, h: 20 };
    expect(rotatedBounds(r, 0)).toEqual(r);
  });

  it('computes the AABB of a 45 degree rotated square', () => {
    const r = { x: 0, y: 0, w: 10, h: 10 };
    const bounds = rotatedBounds(r, Math.PI / 4);
    expect(bounds.w).toBeCloseTo(10 * Math.SQRT2, 6);
    expect(bounds.h).toBeCloseTo(10 * Math.SQRT2, 6);
    // Still centred at (5, 5)
    const center = rectCenter(bounds);
    expect(center.x).toBeCloseTo(5, 6);
    expect(center.y).toBeCloseTo(5, 6);
  });

  it('a 180 degree rotation returns the same AABB', () => {
    const r = { x: 2, y: 3, w: 10, h: 4 };
    const bounds = rotatedBounds(r, Math.PI);
    expect(bounds.x).toBeCloseTo(r.x, 6);
    expect(bounds.y).toBeCloseTo(r.y, 6);
    expect(bounds.w).toBeCloseTo(r.w, 6);
    expect(bounds.h).toBeCloseTo(r.h, 6);
  });
});

describe('toLocal / toWorld', () => {
  it('round-trip for an unrotated shape', () => {
    const shape = makeShape({ x: 10, y: 20, w: 100, h: 50, rotation: 0 });
    const world = { x: 35, y: 45 };
    const local = toLocal(shape, world);
    expect(local.x).toBeCloseTo(25, 9);
    expect(local.y).toBeCloseTo(25, 9);
    const back = toWorld(shape, local);
    expect(back.x).toBeCloseTo(world.x, 9);
    expect(back.y).toBeCloseTo(world.y, 9);
  });

  it('round-trip for a rotated shape', () => {
    const shape = makeShape({ x: 10, y: 20, w: 100, h: 50, rotation: 0.7 });
    const world = { x: 60, y: 10 };
    const local = toLocal(shape, world);
    const back = toWorld(shape, local);
    expect(back.x).toBeCloseTo(world.x, 6);
    expect(back.y).toBeCloseTo(world.y, 6);
  });

  it('the shape centre maps to the centre of its local box', () => {
    const shape = makeShape({ x: 0, y: 0, w: 20, h: 10, rotation: 1.2 });
    const center = { x: shape.x + shape.w / 2, y: shape.y + shape.h / 2 };
    const local = toLocal(shape, center);
    expect(local.x).toBeCloseTo(shape.w / 2, 9);
    expect(local.y).toBeCloseTo(shape.h / 2, 9);
  });
});

// -- distance / hit ---------------------------------------------------------

describe('dist', () => {
  it('computes euclidean distance', () => {
    expect(dist({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
  });
});

describe('distToSegment', () => {
  it('is zero for a point on the segment', () => {
    expect(distToSegment({ x: 5, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBeCloseTo(0, 9);
  });
  it('measures perpendicular distance to an interior projection', () => {
    expect(distToSegment({ x: 5, y: 5 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBeCloseTo(5, 9);
  });
  it('clamps to the nearest endpoint beyond the segment', () => {
    expect(distToSegment({ x: -5, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBeCloseTo(5, 9);
    expect(distToSegment({ x: 15, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBeCloseTo(5, 9);
  });
  it('handles a degenerate zero-length segment', () => {
    expect(distToSegment({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBeCloseTo(5, 9);
  });
});

describe('distToPolyline', () => {
  const pts: Vec[] = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 10 },
  ];
  it('finds the closest segment when open', () => {
    expect(distToPolyline({ x: 10, y: 15 }, pts, false)).toBeCloseTo(5, 9);
  });
  it('considers the closing segment only when closed', () => {
    const openDist = distToPolyline({ x: -5, y: 10 }, pts, false);
    const closedDist = distToPolyline({ x: -5, y: 10 }, pts, true);
    expect(closedDist).toBeLessThan(openDist);
  });
  it('handles empty and single-point input without throwing', () => {
    expect(distToPolyline({ x: 0, y: 0 }, [], false)).toBe(Infinity);
    expect(distToPolyline({ x: 3, y: 4 }, [{ x: 0, y: 0 }], false)).toBeCloseTo(5, 9);
  });
});

describe('pointInPolygon', () => {
  const square: Vec[] = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 10 },
    { x: 0, y: 10 },
  ];
  it('true for an interior point', () => {
    expect(pointInPolygon({ x: 5, y: 5 }, square)).toBe(true);
  });
  it('false for an exterior point', () => {
    expect(pointInPolygon({ x: 20, y: 20 }, square)).toBe(false);
  });

  it('works for a concave polygon', () => {
    // A "C" / notch shape: concave at (5,5)
    const notch: Vec[] = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 5, y: 10 },
      { x: 5, y: 5 },
      { x: 0, y: 5 },
    ];
    expect(pointInPolygon({ x: 7, y: 7 }, notch)).toBe(true);
    expect(pointInPolygon({ x: 2, y: 7 }, notch)).toBe(false);
  });
});

describe('segmentIntersectsRect', () => {
  const rect = { x: 0, y: 0, w: 10, h: 10 };

  it('true when the segment passes through the rect', () => {
    expect(segmentIntersectsRect({ x: -5, y: 5 }, { x: 15, y: 5 }, rect)).toBe(true);
  });
  it('true when an endpoint is inside the rect', () => {
    expect(segmentIntersectsRect({ x: 5, y: 5 }, { x: 100, y: 100 }, rect)).toBe(true);
  });
  it('false when the segment is entirely outside and does not cross', () => {
    expect(segmentIntersectsRect({ x: 20, y: 20 }, { x: 30, y: 30 }, rect)).toBe(false);
  });
  it('true when the segment just grazes a corner', () => {
    expect(segmentIntersectsRect({ x: -5, y: -5 }, { x: 5, y: 5 }, rect)).toBe(true);
  });
  it('false for a segment that passes near but outside the rect', () => {
    // Entirely above the rect (both y well below 0): never enters [0,10].
    expect(segmentIntersectsRect({ x: -5, y: -5 }, { x: 20, y: -1 }, rect)).toBe(false);
  });
});

// -- curves / ink -------------------------------------------------------

function ink(x: number, y: number, p = 0.5): InkPoint {
  return { x, y, p };
}

describe('simplify (RDP)', () => {
  it('keeps the first and last point always', () => {
    const pts = [ink(0, 0), ink(1, 0.1), ink(2, -0.1), ink(3, 0)];
    const result = simplify(pts, 100); // huge tolerance collapses the middle
    expect(result[0]).toEqual(pts[0]);
    expect(result[result.length - 1]).toEqual(pts[pts.length - 1]);
    expect(result.length).toBe(2);
  });

  it('keeps a point that deviates beyond tolerance from a straight run', () => {
    const pts = [ink(0, 0), ink(5, 5), ink(10, 0)]; // sharp spike at (5,5)
    const result = simplify(pts, 0.5);
    expect(result).toHaveLength(3);
    expect(result[1]).toEqual(pts[1]);
  });

  it('drops near-collinear points within tolerance', () => {
    const pts = [ink(0, 0), ink(5, 0.001), ink(10, 0)];
    const result = simplify(pts, 0.1);
    expect(result).toHaveLength(2);
  });

  it('preserves the pressure channel of surviving points exactly', () => {
    const pts = [ink(0, 0, 0.1), ink(5, 5, 0.9), ink(10, 0, 0.3)];
    const result = simplify(pts, 0.01); // tight tolerance keeps everything
    expect(result.map((p) => p.p)).toEqual([0.1, 0.9, 0.3]);
  });

  it('is a no-op for fewer than 3 points', () => {
    const pts = [ink(0, 0), ink(1, 1)];
    expect(simplify(pts, 1)).toEqual(pts);
    expect(simplify([], 1)).toEqual([]);
  });
});

describe('smoothPath', () => {
  it('starts and ends at the original endpoints', () => {
    const pts: Vec[] = [
      { x: 0, y: 0 },
      { x: 10, y: 5 },
      { x: 20, y: 0 },
      { x: 30, y: 10 },
    ];
    const result = smoothPath(pts);
    expect(result[0]).toEqual(pts[0]);
    expect(result[result.length - 1]).toEqual(pts[pts.length - 1]);
  });

  it('passes through every original point, not just the endpoints', () => {
    const pts: Vec[] = [
      { x: 0, y: 0 },
      { x: 10, y: 5 },
      { x: 20, y: 0 },
    ];
    const result = smoothPath(pts);
    // Layout: p0, c1, c2, p1, c1, c2, p2 -> original points at indices 0, 3, 6
    expect(result[3]).toEqual(pts[1]);
    expect(result[6]).toEqual(pts[2]);
  });

  it('handles collinear points without producing NaN', () => {
    const pts: Vec[] = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
    ];
    const result = smoothPath(pts);
    for (const p of result) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
  });

  it('handles duplicate/coincident points without dividing by zero', () => {
    const pts: Vec[] = [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 10, y: 10 },
    ];
    const result = smoothPath(pts);
    for (const p of result) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
  });

  it('returns input unchanged for fewer than 2 points', () => {
    expect(smoothPath([])).toEqual([]);
    expect(smoothPath([{ x: 1, y: 1 }])).toEqual([{ x: 1, y: 1 }]);
  });
});

describe('strokeOutline', () => {
  it('returns an empty array for no points', () => {
    expect(strokeOutline([], 10, false)).toEqual([]);
  });

  it('returns a small polygon for a single point', () => {
    const result = strokeOutline([ink(0, 0, 1)], 10, false);
    expect(result.length).toBeGreaterThanOrEqual(4);
    for (const p of result) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
  });

  it('produces a closed polygon with 2x the point count for a straight stroke', () => {
    const pts = [ink(0, 0, 1), ink(10, 0, 1), ink(20, 0, 1)];
    const result = strokeOutline(pts, 4, false);
    expect(result).toHaveLength(pts.length * 2);
  });

  it('widens with higher pressure', () => {
    const lowPressure = strokeOutline([ink(0, 0, 0), ink(10, 0, 0)], 10, false);
    const highPressure = strokeOutline([ink(0, 0, 1), ink(10, 0, 1)], 10, false);
    // Compare the offset distance from the centreline at the first point.
    const lowOffset = dist(lowPressure[0] as Vec, { x: 0, y: 0 });
    const highOffset = dist(highPressure[0] as Vec, { x: 0, y: 0 });
    expect(highOffset).toBeGreaterThan(lowOffset);
  });

  it('tapers near-zero at the very start and end when taper is true', () => {
    const pts: InkPoint[] = [];
    for (let i = 0; i <= 20; i++) pts.push(ink(i * 5, 0, 1));
    const tapered = strokeOutline(pts, 10, true);
    const untapered = strokeOutline(pts, 10, false);

    const taperedStartOffset = dist(tapered[0] as Vec, { x: pts[0]!.x, y: pts[0]!.y });
    const untaperedStartOffset = dist(untapered[0] as Vec, { x: pts[0]!.x, y: pts[0]!.y });
    expect(taperedStartOffset).toBeLessThan(untaperedStartOffset);
  });

  it('never produces NaN/Infinity coordinates', () => {
    const pts = [ink(0, 0, 0.5), ink(0, 0, 0.5), ink(5, 5, 1)]; // includes a duplicate point
    const result = strokeOutline(pts, 8, true);
    for (const p of result) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
  });
});

// -- misc -----------------------------------------------------------------

describe('clamp', () => {
  it('clamps within range', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-5, 0, 10)).toBe(0);
    expect(clamp(15, 0, 10)).toBe(10);
  });
});

describe('lerp', () => {
  it('interpolates linearly', () => {
    expect(lerp(0, 10, 0.5)).toBe(5);
    expect(lerp(0, 10, 0)).toBe(0);
    expect(lerp(0, 10, 1)).toBe(10);
  });
});

describe('snapAngle', () => {
  it('snaps within tolerance', () => {
    const step = Math.PI / 4;
    const result = snapAngle(step + 0.01, step, 0.05);
    expect(result).toBeCloseTo(step, 9);
  });

  it('leaves angles outside tolerance unchanged', () => {
    const step = Math.PI / 4;
    const result = snapAngle(step + 0.2, step, 0.05);
    expect(result).toBeCloseTo(step + 0.2, 9);
  });
});

describe('smoothInk — taking the digitiser jitter out of handwriting', () => {
  it('reduces wobble on a line that should be straight', () => {
    // A hand-drawn straight line: real signal plus +/-0.4px of tremor.
    const raw = Array.from({ length: 40 }, (_, i) => ({
      x: i * 5,
      y: (i % 2 === 0 ? 0.4 : -0.4),
      p: 0.5,
    }));
    const smoothed = smoothInk(raw);
    const wobble = (pts: { y: number }[]): number =>
      pts.slice(1, -1).reduce((acc, q) => acc + Math.abs(q.y), 0) / (pts.length - 2);

    expect(wobble(smoothed)).toBeLessThan(wobble(raw) * 0.4);
  });

  it('pins the endpoints exactly', () => {
    // A stroke must start and end where the pen did, or dotting an i misses.
    const raw = [
      { x: 0, y: 0, p: 0.1 },
      { x: 10, y: 9, p: 0.9 },
      { x: 20, y: 1, p: 0.4 },
      { x: 30, y: 11, p: 0.6 },
      { x: 40, y: 2, p: 0.2 },
    ];
    const out = smoothInk(raw);
    expect(out[0]).toEqual(raw[0]);
    expect(out[out.length - 1]).toEqual(raw[raw.length - 1]);
  });

  it('keeps the point count and smooths pressure too', () => {
    const raw = Array.from({ length: 20 }, (_, i) => ({ x: i, y: 0, p: i % 2 ? 1 : 0 }));
    const out = smoothInk(raw);
    expect(out).toHaveLength(raw.length);
    const mid = out[10] as { p: number };
    expect(mid.p).toBeGreaterThan(0.2);
    expect(mid.p).toBeLessThan(0.8);
  });

  it('does not drift the stroke sideways near the ends', () => {
    // The window shrinks as it approaches an endpoint; an off-centre window
    // would pull the line away from where it was actually drawn.
    const raw = Array.from({ length: 30 }, (_, i) => ({ x: i * 3, y: 100, p: 0.5 }));
    const out = smoothInk(raw);
    for (const q of out) expect(q.y).toBeCloseTo(100, 6);
  });

  it('is a no-op for degenerate input and for strength 0', () => {
    expect(smoothInk([])).toEqual([]);
    const two = [{ x: 0, y: 0, p: 1 }, { x: 5, y: 5, p: 1 }];
    expect(smoothInk(two)).toEqual(two);
    const many = Array.from({ length: 10 }, (_, i) => ({ x: i, y: i % 3, p: 0.5 }));
    expect(smoothInk(many, 0)).toEqual(many);
  });

  it('never mutates its input', () => {
    const raw = Array.from({ length: 10 }, (_, i) => ({ x: i, y: i % 2, p: 0.5 }));
    const copy = JSON.parse(JSON.stringify(raw));
    smoothInk(raw);
    expect(raw).toEqual(copy);
  });
});
