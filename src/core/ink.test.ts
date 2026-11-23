import { describe, expect, it } from 'vitest';
import { inkOutline, inkRadius } from '@/core/ink';
import type { InkPoint, Vec } from '@/core/types';

const line = (n: number, len: number, p = 1): InkPoint[] =>
  Array.from({ length: n }, (_, i) => ({ x: (i / (n - 1)) * len, y: 0, p }));

const finite = (pts: Vec[]): boolean => pts.every((q) => Number.isFinite(q.x) && Number.isFinite(q.y));
const maxAbsY = (pts: Vec[]): number => Math.max(...pts.map((q) => Math.abs(q.y)));

/** Shoelace area; sign gives winding. */
const area = (pts: Vec[]): number => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i] as Vec;
    const q = pts[(i + 1) % pts.length] as Vec;
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
};

describe('inkRadius', () => {
  it('is the nominal radius at full pressure whatever the thinning', () => {
    expect(inkRadius(10, 0, 1)).toBe(5);
    expect(inkRadius(10, 1, 1)).toBe(5);
  });
  it('ignores pressure when thinning is 0', () => {
    expect(inkRadius(10, 0, 0.1)).toBe(5);
  });
  it('narrows with light pressure in proportion to thinning', () => {
    expect(inkRadius(10, 0.5, 0)).toBeCloseTo(2.5);
    expect(inkRadius(10, 1, 0.2)).toBeCloseTo(1);
  });
});

describe('inkOutline', () => {
  it('returns nothing for no points', () => {
    expect(inkOutline([], { size: 4, thinning: 0.5, taper: true })).toEqual([]);
  });

  it('draws a tap as a round dot, not a speck', () => {
    const out = inkOutline([{ x: 0, y: 0, p: 0.1 }], { size: 10, thinning: 1, taper: true });
    expect(out.length).toBeGreaterThan(8);
    const r = Math.hypot((out[0] as Vec).x, (out[0] as Vec).y);
    expect(r).toBeGreaterThanOrEqual(2);
    for (const q of out) expect(Math.hypot(q.x, q.y)).toBeCloseTo(r, 6);
  });

  it('is exactly the nominal width along an untapered uniform line', () => {
    const out = inkOutline(line(20, 100), { size: 8, thinning: 0, taper: false });
    expect(finite(out)).toBe(true);
    expect(maxAbsY(out)).toBeCloseTo(4, 6);
  });

  it('has round caps that extend half a width past each end', () => {
    const out = inkOutline(line(20, 100), { size: 8, thinning: 0, taper: false });
    const xs = out.map((q) => q.x);
    expect(Math.min(...xs)).toBeCloseTo(-4, 1);
    expect(Math.max(...xs)).toBeCloseTo(104, 1);
  });

  it('tapers to a small round tip, not a needle and not full width', () => {
    const out = inkOutline(line(60, 300), { size: 10, thinning: 0, taper: true });
    // Points at the very start: the first rail pair and its cap.
    const nearStart = out.filter((q) => q.x >= -1e-9 && q.x < 1).map((q) => Math.abs(q.y));
    expect(nearStart.length).toBeGreaterThan(0);
    const tip = Math.max(...nearStart);
    expect(tip).toBeGreaterThan(0.3);
    expect(tip).toBeLessThan(3);
    expect(maxAbsY(out)).toBeCloseTo(5, 4);
  });

  it('does not copy sub-width jitter onto the edges', () => {
    // A straight line with 0.3-unit zig-zag noise on a 10-unit pen.
    const noisy: InkPoint[] = Array.from({ length: 200 }, (_, i) => ({ x: i, y: i % 2 ? 0.3 : -0.3, p: 1 }));
    const out = inkOutline(noisy, { size: 10, thinning: 0, taper: false });
    // Far fewer rail points than input points: jitter was filtered, not traced.
    expect(out.length).toBeLessThan(noisy.length);
  });

  it('rounds a hairpin turn instead of spiking past it', () => {
    const pts: InkPoint[] = [
      ...line(20, 100),
      ...Array.from({ length: 19 }, (_, i) => ({ x: 100 - ((i + 1) / 19) * 100, y: 0.5, p: 1 })),
    ];
    const out = inkOutline(pts, { size: 8, thinning: 0, taper: false });
    expect(finite(out)).toBe(true);
    // A spike would shoot far beyond the turn; a round turn stays within a
    // radius of it.
    expect(Math.max(...out.map((q) => q.x))).toBeLessThan(100 + 4 + 0.5);
  });

  it('keeps one consistent winding so nonzero fill is solid', () => {
    const curve: InkPoint[] = Array.from({ length: 80 }, (_, i) => {
      const a = (i / 79) * Math.PI;
      return { x: Math.cos(a) * 50, y: Math.sin(a) * 50, p: 0.6 };
    });
    const out = inkOutline(curve, { size: 6, thinning: 0.5, taper: true });
    expect(finite(out)).toBe(true);
    expect(Math.abs(area(out))).toBeGreaterThan(50);
  });

  it('ignores duplicate points', () => {
    const pts: InkPoint[] = [
      { x: 0, y: 0, p: 1 },
      { x: 0, y: 0, p: 1 },
      { x: 50, y: 0, p: 1 },
      { x: 50, y: 0, p: 1 },
      { x: 100, y: 0, p: 1 },
    ];
    const out = inkOutline(pts, { size: 4, thinning: 0, taper: false });
    expect(finite(out)).toBe(true);
    expect(maxAbsY(out)).toBeCloseTo(2, 6);
  });

  it('does not mutate its input', () => {
    const pts = line(10, 50, 0.5);
    const copy = JSON.parse(JSON.stringify(pts)) as InkPoint[];
    inkOutline(pts, { size: 4, thinning: 0.5, taper: true });
    expect(pts).toEqual(copy);
  });
});
