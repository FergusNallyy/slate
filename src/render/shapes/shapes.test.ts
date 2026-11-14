import { describe, expect, it } from 'vitest';
import type {
  ArrowShape,
  DrawShape,
  GeoKind,
  GeoShape,
  LineShape,
  Shape,
  ShapeType,
  Vec,
} from '@/core/types';
import { getShapeUtil, hasShapeUtil } from '@/render/shapes';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { geoGeometry, geoUtil } from '@/render/shapes/geo';
import { drawUtil } from '@/render/shapes/draw';
import { lineUtil } from '@/render/shapes/line';
import { arrowUtil } from '@/render/shapes/arrow';
import { frameUtil } from '@/render/shapes/frame';
import { hachureSegments, hachureEntry, jitterPoints, hashString } from '@/render/shapes/hachure';

const STYLE = {
  stroke: 't:ink',
  fill: 't:accent3',
  fillStyle: 'none',
  strokeWidth: 'm',
  dash: 'solid',
  sketchiness: 0,
} as const;

const TEXT = {
  text: '',
  font: 'sans',
  fontSize: 16,
  bold: false,
  italic: false,
  align: 'center',
  valign: 'middle',
  color: 't:ink',
} as const;

function base(id: string) {
  return { id, parent: null, index: 'a0', rotation: 0, opacity: 1, locked: false, hidden: false } as const;
}

function geo(over: Partial<GeoShape> = {}): GeoShape {
  return {
    ...base('g1'),
    type: 'geo',
    geo: 'rect',
    x: 100,
    y: 200,
    w: 80,
    h: 40,
    style: { ...STYLE },
    label: { ...TEXT },
    ...over,
  };
}

describe('registerAllShapeUtils', () => {
  it('registers a util for every ShapeType', () => {
    registerAllShapeUtils();
    const types: ShapeType[] = ['geo', 'draw', 'text', 'note', 'image', 'line', 'arrow', 'frame', 'group'];
    for (const t of types) {
      expect(hasShapeUtil(t)).toBe(true);
      expect(getShapeUtil(t).type).toBe(t);
    }
  });

  it('defaults() produce shapes whose util returns finite bounds', () => {
    registerAllShapeUtils();
    const types: ShapeType[] = ['geo', 'draw', 'text', 'note', 'image', 'line', 'arrow', 'frame', 'group'];
    for (const t of types) {
      const util = getShapeUtil(t);
      const d = util.defaults() as unknown as Record<string, unknown>;
      const shape = { ...d, id: 'x', parent: null, index: 'a' } as unknown as Shape;
      const b = (util as unknown as { bounds(s: Shape): { x: number; y: number; w: number; h: number } }).bounds(shape);
      for (const k of ['x', 'y', 'w', 'h'] as const) expect(Number.isFinite(b[k])).toBe(true);
    }
  });
});

describe('geo bounds', () => {
  it('includes stroke width', () => {
    const b = geoUtil.bounds(geo());
    expect(b.x).toBeLessThan(100);
    expect(b.y).toBeLessThan(200);
    expect(b.x + b.w).toBeGreaterThan(180);
    expect(b.y + b.h).toBeGreaterThan(240);
  });

  it('grows with stroke width', () => {
    const thin = geoUtil.bounds(geo({ style: { ...STYLE, strokeWidth: 's' } }));
    const fat = geoUtil.bounds(geo({ style: { ...STYLE, strokeWidth: 'xl' } }));
    expect(fat.w).toBeGreaterThan(thin.w);
  });

  it('includes rotation (90deg swaps extents about the centre)', () => {
    const b = geoUtil.bounds(geo({ rotation: Math.PI / 2 }));
    const cx = 140;
    const cy = 220;
    expect(b.x + b.w / 2).toBeCloseTo(cx, 5);
    expect(b.y + b.h / 2).toBeCloseTo(cy, 5);
    expect(b.h).toBeGreaterThan(80);
    expect(b.w).toBeLessThan(60);
  });

  it('never under-reports the rotated corners', () => {
    const s = geo({ rotation: 0.7 });
    const b = geoUtil.bounds(s);
    const cx = s.x + s.w / 2;
    const cy = s.y + s.h / 2;
    for (const [px, py] of [
      [s.x, s.y],
      [s.x + s.w, s.y],
      [s.x, s.y + s.h],
      [s.x + s.w, s.y + s.h],
    ] as const) {
      const dx = px - cx;
      const dy = py - cy;
      const rx = cx + dx * Math.cos(0.7) - dy * Math.sin(0.7);
      const ry = cy + dx * Math.sin(0.7) + dy * Math.cos(0.7);
      expect(rx).toBeGreaterThanOrEqual(b.x);
      expect(rx).toBeLessThanOrEqual(b.x + b.w);
      expect(ry).toBeGreaterThanOrEqual(b.y);
      expect(ry).toBeLessThanOrEqual(b.y + b.h);
    }
  });

  it('covers every geometry kind inside its padded bounds', () => {
    const kinds: GeoKind[] = [
      'rect', 'roundRect', 'ellipse', 'triangle', 'diamond', 'pentagon',
      'hexagon', 'star', 'cloud', 'cylinder', 'blockArrow', 'speechBubble',
    ];
    for (const k of kinds) {
      const g = geoGeometry(k, 120, 80);
      for (const p of g.poly) {
        expect(p.x).toBeGreaterThanOrEqual(-0.01);
        expect(p.x).toBeLessThanOrEqual(120.01);
        expect(p.y).toBeGreaterThanOrEqual(-0.01);
        expect(p.y).toBeLessThanOrEqual(80.01);
      }
    }
  });
});

describe('geo hitTest', () => {
  const filled = (kind: GeoKind) => geo({ geo: kind, w: 100, h: 100, style: { ...STYLE, fillStyle: 'solid' } });

  it('rect: inside, outside, edge tolerance', () => {
    const s = filled('rect');
    expect(geoUtil.hitTest(s, { x: 50, y: 50 }, 2)).toBe(true);
    expect(geoUtil.hitTest(s, { x: 150, y: 50 }, 2)).toBe(false);
    expect(geoUtil.hitTest(s, { x: 102, y: 50 }, 2)).toBe(true);
    expect(geoUtil.hitTest(s, { x: 110, y: 50 }, 2)).toBe(false);
  });

  it('unfilled rect is only hittable on its outline', () => {
    const s = geo({ w: 100, h: 100 });
    expect(geoUtil.hitTest(s, { x: 50, y: 50 }, 2)).toBe(false);
    expect(geoUtil.hitTest(s, { x: 0, y: 50 }, 2)).toBe(true);
    expect(geoUtil.hitTest(s, { x: 50, y: 100 }, 2)).toBe(true);
  });

  it('ellipse: corners of the box are outside', () => {
    const s = filled('ellipse');
    expect(geoUtil.hitTest(s, { x: 50, y: 50 }, 1)).toBe(true);
    expect(geoUtil.hitTest(s, { x: 3, y: 3 }, 1)).toBe(false);
    expect(geoUtil.hitTest(s, { x: 99, y: 50 }, 1)).toBe(true);
  });

  it('triangle: apex region narrow, base wide', () => {
    const s = filled('triangle');
    expect(geoUtil.hitTest(s, { x: 50, y: 60 }, 1)).toBe(true);
    expect(geoUtil.hitTest(s, { x: 5, y: 10 }, 1)).toBe(false);
    expect(geoUtil.hitTest(s, { x: 10, y: 95 }, 1)).toBe(true);
  });

  it('diamond: box corner is outside, centre inside', () => {
    const s = filled('diamond');
    expect(geoUtil.hitTest(s, { x: 50, y: 50 }, 1)).toBe(true);
    expect(geoUtil.hitTest(s, { x: 5, y: 5 }, 1)).toBe(false);
  });

  it('star: centre inside, notch between points outside', () => {
    const s = filled('star');
    expect(geoUtil.hitTest(s, { x: 50, y: 50 }, 1)).toBe(true);
    expect(geoUtil.hitTest(s, { x: 4, y: 4 }, 1)).toBe(false);
  });

  it('cylinder and cloud contain their centre', () => {
    expect(geoUtil.hitTest(filled('cylinder'), { x: 50, y: 50 }, 1)).toBe(true);
    expect(geoUtil.hitTest(filled('cloud'), { x: 50, y: 50 }, 1)).toBe(true);
  });
});

describe('resize', () => {
  it('geo adopts the new box and clamps to >= 1', () => {
    const s = geo();
    const r = geoUtil.resize(s, { x: 10, y: 20, w: 0, h: 50 }, { handle: 'se', lockAspect: false, initial: s });
    expect(r).toEqual({ x: 10, y: 20, w: 1, h: 50 });
  });

  it('draw scales its points proportionally from the initial shape', () => {
    const s: DrawShape = {
      ...base('d1'),
      type: 'draw',
      x: 0,
      y: 0,
      w: 100,
      h: 50,
      points: [
        { x: 0, y: 0, p: 0.5 },
        { x: 100, y: 50, p: 0.5 },
      ],
      style: { ...STYLE },
      highlighter: false,
      closed: false,
    };
    const r = drawUtil.resize(s, { x: 0, y: 0, w: 200, h: 100 }, { handle: 'se', lockAspect: false, initial: s });
    expect(r.points?.[1]).toEqual({ x: 200, y: 100, p: 0.5 });
  });

  it('line scales its points', () => {
    const s: LineShape = {
      ...base('l1'),
      type: 'line',
      kind: 'polyline',
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ],
      style: { ...STYLE },
    };
    const r = lineUtil.resize(s, { x: 5, y: 5, w: 30, h: 20 }, { handle: 'se', lockAspect: false, initial: s });
    expect(r.points?.[1]).toEqual({ x: 30, y: 20 });
  });
});

describe('anchors', () => {
  it('are normalised 0..1 and include edge midpoints and the centre', () => {
    registerAllShapeUtils();
    for (const t of ['geo', 'draw', 'text', 'note', 'image', 'line', 'arrow', 'frame', 'group'] as ShapeType[]) {
      const util = getShapeUtil(t) as unknown as { anchors(s: Shape): Vec[]; defaults(): object };
      const a = util.anchors({ ...util.defaults(), id: 'x', parent: null, index: 'a' } as unknown as Shape);
      expect(a.length).toBeGreaterThanOrEqual(5);
      for (const p of a) {
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.x).toBeLessThanOrEqual(1);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeLessThanOrEqual(1);
      }
      expect(a).toContainEqual({ x: 0.5, y: 0.5 });
      expect(a).toContainEqual({ x: 0.5, y: 0 });
    }
  });
});

describe('draw ink', () => {
  const ink = (over: Partial<DrawShape> = {}): DrawShape => ({
    ...base('d2'),
    type: 'draw',
    x: 1000,
    y: 1000,
    w: 50,
    h: 50,
    points: [
      { x: 0, y: 0, p: 0.5 },
      { x: 50, y: 50, p: 0.5 },
    ],
    style: { ...STYLE },
    highlighter: false,
    closed: false,
    ...over,
  });

  it('bounds contain the stroke and shift with the shape', () => {
    const b = drawUtil.bounds(ink());
    expect(b.x).toBeLessThan(1000);
    expect(b.x + b.w).toBeGreaterThan(1050);
  });

  it('highlighter is fatter', () => {
    const a = drawUtil.bounds(ink());
    const b = drawUtil.bounds(ink({ highlighter: true }));
    expect(b.w).toBeGreaterThan(a.w);
  });

  it('hitTest follows the stroke', () => {
    const s = ink();
    expect(drawUtil.hitTest(s, { x: 25, y: 25 }, 2)).toBe(true);
    expect(drawUtil.hitTest(s, { x: 50, y: 0 }, 2)).toBe(false);
  });
});

describe('line', () => {
  it('bezier bounds include the whole smoothed curve', () => {
    const s: LineShape = {
      ...base('l2'),
      type: 'line',
      kind: 'bezier',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      points: [
        { x: 0, y: 0 },
        { x: 50, y: 100 },
        { x: 100, y: 0 },
      ],
      style: { ...STYLE },
    };
    const b = lineUtil.bounds(s);
    expect(b.x).toBeLessThan(0);
    expect(b.x + b.w).toBeGreaterThan(100);
  });
});

describe('arrow', () => {
  const arrow = (over: Partial<ArrowShape> = {}): ArrowShape => ({
    ...base('a1'),
    type: 'arrow',
    x: 0,
    y: 0,
    w: 100,
    h: 0,
    start: { kind: 'point', x: 0, y: 0 },
    end: { kind: 'point', x: 100, y: 0 },
    routing: 'straight',
    startHead: 'none',
    endHead: 'arrow',
    style: { ...STYLE },
    label: { ...TEXT },
    ...over,
  });

  it('falls back to a straight line when there is no route', () => {
    const s = arrow();
    expect(arrowUtil.hitTest(s, { x: 50, y: 1 }, 2)).toBe(true);
    expect(arrowUtil.hitTest(s, { x: 50, y: 20 }, 2)).toBe(false);
  });

  it('bounds come from the world route and cover the arrowhead', () => {
    const s = arrow({
      x: 500,
      y: 500,
      w: 200,
      h: 100,
      route: [
        { x: 500, y: 500 },
        { x: 700, y: 500 },
        { x: 700, y: 600 },
      ],
    });
    const b = arrowUtil.bounds(s);
    expect(b.x).toBeLessThan(500);
    expect(b.x + b.w).toBeGreaterThan(700);
    expect(b.y + b.h).toBeGreaterThan(600);
  });

  it('hit-tests the local route derived from the world route', () => {
    const s = arrow({
      x: 500,
      y: 500,
      w: 200,
      h: 100,
      route: [
        { x: 500, y: 500 },
        { x: 700, y: 500 },
        { x: 700, y: 600 },
      ],
    });
    expect(arrowUtil.hitTest(s, { x: 100, y: 0 }, 2)).toBe(true); // on first leg
    expect(arrowUtil.hitTest(s, { x: 200, y: 50 }, 2)).toBe(true); // on second leg
    expect(arrowUtil.hitTest(s, { x: 50, y: 80 }, 2)).toBe(false);
  });
});

describe('frame', () => {
  it('is hit on its border and name strip, not its interior', () => {
    const f = { ...frameUtil.defaults(), id: 'f1', parent: null, index: 'a' } as ReturnType<typeof frameUtil.defaults> & {
      id: string;
      parent: null;
      index: string;
    };
    const shape = f as unknown as Parameters<typeof frameUtil.hitTest>[0];
    expect(frameUtil.hitTest(shape, { x: 200, y: 150 }, 2)).toBe(false);
    expect(frameUtil.hitTest(shape, { x: 0, y: 150 }, 2)).toBe(true);
    expect(frameUtil.hitTest(shape, { x: 20, y: -4 }, 2)).toBe(true);
  });
});

describe('hachure determinism', () => {
  const poly = geoGeometry('ellipse', 120, 80).poly;

  it('same inputs give identical segments', () => {
    const a = hachureSegments(poly, -0.7, 8, hashString('abc'), 1);
    const b = hachureSegments(poly, -0.7, 8, hashString('abc'), 1);
    expect(a.length).toBeGreaterThan(0);
    expect(a).toEqual(b);
  });

  it('different ids give different wobble', () => {
    const a = hachureSegments(poly, -0.7, 8, hashString('abc'), 1);
    const b = hachureSegments(poly, -0.7, 8, hashString('xyz'), 1);
    expect(a).not.toEqual(b);
  });

  it('segments stay inside the polygon bounding box (zero wobble)', () => {
    const segs = hachureSegments(poly, -0.7, 8, 1, 0);
    for (let i = 0; i < segs.length; i += 2) {
      expect(segs[i]).toBeGreaterThanOrEqual(-0.01);
      expect(segs[i]).toBeLessThanOrEqual(120.01);
      expect(segs[i + 1]).toBeGreaterThanOrEqual(-0.01);
      expect(segs[i + 1]).toBeLessThanOrEqual(80.01);
    }
  });

  it('jitter is deterministic per seed', () => {
    expect(jitterPoints(poly, true, 7, 2)).toEqual(jitterPoints(poly, true, 7, 2));
    expect(jitterPoints(poly, true, 7, 2)).not.toEqual(jitterPoints(poly, true, 8, 2));
  });

  it('cache returns identical segments for the same shape id and signature', () => {
    const a = hachureEntry('shape-1', 'sig', () => poly, 8, 1, 80);
    const first = a.segments.slice();
    const b = hachureEntry('shape-1', 'sig', () => poly, 8, 1, 80);
    expect(b).toBe(a);
    expect(b.segments).toEqual(first);
    // A fresh id regenerates but a recomputation for the same id after eviction is still equal.
    const c = hachureEntry('shape-1', 'sig2', () => poly, 8, 1, 80);
    expect(c.segments).toEqual(first);
  });
});
