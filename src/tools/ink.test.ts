import { describe, it, expect } from 'vitest';
import type { InkPoint } from '@/core/types';
import {
  pressureToWidth,
  speedToPressure,
  needsSynthPressure,
  simplifyTolerance,
  boundsOfPoints,
  strokeGeometry,
  MIN_SYNTH_PRESSURE,
  MAX_SPEED_PX_PER_MS,
} from '@/tools/draw';
import { sliceStroke, sweptSegments, segmentDistance } from '@/tools/eraser';

/** Horizontal stroke 0..100 every 10 units at y=0, pressure varying per point. */
function line(): InkPoint[] {
  return Array.from({ length: 11 }, (_, i) => ({ x: i * 10, y: 0, p: i / 10 }));
}

describe('pressure and width', () => {
  it('maps pressure to width with a 30% floor', () => {
    expect(pressureToWidth(0, 10)).toBeCloseTo(3);
    expect(pressureToWidth(1, 10)).toBeCloseTo(10);
    expect(pressureToWidth(0.5, 10)).toBeCloseTo(6.5);
    expect(pressureToWidth(5, 10)).toBeCloseTo(10);
  });

  it('synthesises thicker lines for slower mouse movement', () => {
    expect(speedToPressure(0)).toBe(1);
    expect(speedToPressure(MAX_SPEED_PX_PER_MS)).toBeCloseTo(MIN_SYNTH_PRESSURE);
    expect(speedToPressure(100)).toBeCloseTo(MIN_SYNTH_PRESSURE);
    expect(speedToPressure(0.5)).toBeGreaterThan(speedToPressure(1.5));
  });

  it('only synthesises for devices without real pressure', () => {
    expect(needsSynthPressure({ type: 'mouse', pressure: 0.5 })).toBe(true);
    expect(needsSynthPressure({ type: 'touch', pressure: 0.5 })).toBe(true);
    expect(needsSynthPressure({ type: 'pen', pressure: 0.5 })).toBe(false);
    expect(needsSynthPressure({ type: 'pen', pressure: 0.8 })).toBe(false);
  });
});

describe('simplify tolerance', () => {
  it('is constant in screen terms: shrinks as you zoom in, grows as you zoom out', () => {
    expect(simplifyTolerance(1)).toBeCloseTo(0.75);
    expect(simplifyTolerance(4)).toBeCloseTo(0.75 / 4);
    expect(simplifyTolerance(0.1)).toBeCloseTo(7.5);
    // tolerance * scale == screen px at every zoom
    for (const z of [0.01, 0.5, 1, 20]) expect(simplifyTolerance(z) * z).toBeCloseTo(0.75);
  });
});

describe('bounding box', () => {
  it('computes bounds and local points', () => {
    const world: InkPoint[] = [
      { x: 100, y: 200, p: 0.2 },
      { x: 130, y: 180, p: 0.4 },
      { x: 110, y: 240, p: 0.6 },
    ];
    expect(boundsOfPoints(world)).toEqual({ x: 100, y: 180, w: 30, h: 60 });
    const g = strokeGeometry(world);
    expect(g).toMatchObject({ x: 100, y: 180, w: 30, h: 60 });
    expect(g.points).toEqual([
      { x: 0, y: 20, p: 0.2 },
      { x: 30, y: 0, p: 0.4 },
      { x: 10, y: 60, p: 0.6 },
    ]);
  });

  it('handles empty and single-point input', () => {
    expect(boundsOfPoints([])).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(strokeGeometry([{ x: 5, y: 6, p: 1 }])).toMatchObject({ x: 5, y: 6, w: 0, h: 0 });
  });
});

describe('sweep geometry', () => {
  it('builds segments and a degenerate one for a single sample', () => {
    expect(sweptSegments([])).toEqual([]);
    expect(sweptSegments([{ x: 1, y: 1 }])).toHaveLength(1);
    expect(sweptSegments([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }])).toHaveLength(2);
  });

  it('segmentDistance is 0 for crossings and positive for gaps', () => {
    expect(segmentDistance({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 10, y: 0 })).toBe(0);
    expect(segmentDistance({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 5 }, { x: 10, y: 5 })).toBeCloseTo(5);
  });
});

describe('sliceStroke', () => {
  const vertical = (x: number, y0 = -20, y1 = 20) => [
    { x, y: y0 },
    { x, y: y1 },
  ];

  it('leaves untouched strokes alone', () => {
    const r = sliceStroke(line(), vertical(500), 3);
    expect(r.changed).toBe(false);
    expect(r.runs).toHaveLength(1);
    expect(r.runs[0]).toHaveLength(11);
  });

  it('a stroke crossed once yields two fragments', () => {
    const r = sliceStroke(line(), vertical(50), 3);
    expect(r.changed).toBe(true);
    expect(r.runs).toHaveLength(2);
    expect(r.runs[0]?.map((p) => p.x)).toEqual([0, 10, 20, 30, 40]);
    expect(r.runs[1]?.map((p) => p.x)).toEqual([60, 70, 80, 90, 100]);
  });

  it('a stroke crossed twice yields three fragments', () => {
    // One swept path that visits x=30 then x=70.
    const path = [
      { x: 30, y: -20 },
      { x: 30, y: 20 },
      { x: 70, y: 20 },
      { x: 70, y: -20 },
    ];
    const r = sliceStroke(line(), path, 3);
    expect(r.runs).toHaveLength(3);
    expect(r.runs.map((run) => run.map((p) => p.x))).toEqual([
      [0, 10, 20],
      [40, 50, 60],
      [80, 90, 100],
    ]);
  });

  it('a graze at the end yields one fragment', () => {
    const r = sliceStroke(line(), vertical(100), 3);
    expect(r.changed).toBe(true);
    expect(r.runs).toHaveLength(1);
    expect(r.runs[0]?.map((p) => p.x)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });

  it('preserves pressure on surviving points', () => {
    const r = sliceStroke(line(), vertical(50), 3);
    for (const run of r.runs) for (const p of run) expect(p.p).toBeCloseTo(p.x / 100);
  });

  it('drops degenerate fragments shorter than 2 points', () => {
    // Erase x=20 and x=40: leaves lone point at x=30, which must be dropped.
    const path = [
      { x: 20, y: -20 },
      { x: 20, y: 20 },
      { x: 40, y: 20 },
      { x: 40, y: -20 },
    ];
    const r = sliceStroke(line(), path, 3);
    const xs = r.runs.map((run) => run.map((p) => p.x));
    expect(xs).toEqual([
      [0, 10],
      [50, 60, 70, 80, 90, 100],
    ]);
  });

  it('cuts between sparse points when the eraser jumps across a segment', () => {
    const sparse: InkPoint[] = [
      { x: 0, y: 0, p: 1 },
      { x: 10, y: 0, p: 1 },
      { x: 100, y: 0, p: 1 },
      { x: 110, y: 0, p: 1 },
    ];
    const r = sliceStroke(sparse, vertical(50), 3);
    expect(r.runs).toHaveLength(2);
    expect(r.runs[0]).toHaveLength(2);
    expect(r.runs[1]).toHaveLength(2);
  });

  it('erasing everything leaves no fragments', () => {
    const r = sliceStroke(line(), [{ x: 0, y: 0 }, { x: 100, y: 0 }], 3);
    expect(r.changed).toBe(true);
    expect(r.runs).toHaveLength(0);
  });

  it('a fast sweep (single long segment) cannot skip over the stroke', () => {
    const r = sliceStroke(line(), [{ x: 50, y: -1000 }, { x: 50, y: 1000 }], 2);
    expect(r.runs).toHaveLength(2);
  });
});
