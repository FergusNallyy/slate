import { describe, expect, it } from 'vitest';
import type { ArrowShape, ArrowTerminal, GeoShape, Shape, Vec } from '@/core/types';
import {
  ELBOW_STUB,
  anchorToWorld,
  arrowheadTransform,
  autoAnchor,
  clipToShape,
  resolveArrow,
  resolveTerminal,
  routeCurved,
  routeElbow,
  routeFor,
  routeStraight,
  type RouteEnd,
} from '@/layout/route';

function geo(id: string, x: number, y: number, w: number, h: number, over: Partial<GeoShape> = {}): GeoShape {
  return {
    id,
    type: 'geo',
    parent: null,
    index: 'a0',
    x,
    y,
    w,
    h,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    geo: 'rect',
    style: { stroke: 't:ink', fill: 't:accent3', fillStyle: 'none', strokeWidth: 'm', dash: 'solid', sketchiness: 0 },
    label: {
      text: '',
      font: 'sans',
      fontSize: 18,
      bold: false,
      italic: false,
      align: 'center',
      valign: 'middle',
      color: 't:ink',
    },
    ...over,
  };
}

function lookupOf(...shapes: Shape[]) {
  const m = new Map(shapes.map((s) => [s.id, s]));
  return { get: (id: string) => m.get(id) };
}

function arrow(start: ArrowTerminal, end: ArrowTerminal, routing: ArrowShape['routing'] = 'straight'): ArrowShape {
  return {
    id: 'arr',
    type: 'arrow',
    parent: null,
    index: 'a1',
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    start,
    end,
    routing,
    startHead: 'none',
    endHead: 'arrow',
    style: geo('t', 0, 0, 1, 1).style,
    label: geo('t', 0, 0, 1, 1).label,
  };
}

const bound = (shape: string, ax: number, ay: number, auto = false): ArrowTerminal => ({
  kind: 'bound',
  shape,
  anchor: { x: ax, y: ay },
  auto,
});

const finite = (pts: Vec[]) => pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
const orthogonal = (pts: Vec[]) =>
  pts.every((p, i) => i === 0 || Math.abs(p.x - (pts[i - 1] as Vec).x) < 1e-6 || Math.abs(p.y - (pts[i - 1] as Vec).y) < 1e-6);
const segLen = (pts: Vec[], i: number) => Math.hypot(pts[i + 1]!.x - pts[i]!.x, pts[i + 1]!.y - pts[i]!.y);

describe('resolveTerminal', () => {
  it('returns free points as-is', () => {
    expect(resolveTerminal({ kind: 'point', x: 3, y: 4 }, lookupOf())).toEqual({ x: 3, y: 4 });
  });

  it('maps a normalised anchor through the target box', () => {
    const a = geo('a', 100, 200, 80, 40);
    expect(resolveTerminal(bound('a', 1, 0.5), lookupOf(a))).toEqual({ x: 180, y: 220 });
    expect(resolveTerminal(bound('a', 0, 0), lookupOf(a))).toEqual({ x: 100, y: 200 });
  });

  it('honours the target rotation', () => {
    // 100x20 box centred (50,10), rotated 90deg clockwise: its east midpoint (100,10)
    // swings to the bottom of the centre -> (50, 60).
    const a = geo('a', 0, 0, 100, 20, { rotation: Math.PI / 2 });
    const p = resolveTerminal(bound('a', 1, 0.5), lookupOf(a)) as Vec;
    expect(p.x).toBeCloseTo(50, 9);
    expect(p.y).toBeCloseTo(60, 9);
    const q = anchorToWorld(a, { x: 0.5, y: 0.5 });
    expect(q.x).toBeCloseTo(50, 9);
    expect(q.y).toBeCloseTo(10, 9);
  });

  it('returns null for a missing target', () => {
    expect(resolveTerminal(bound('gone', 0.5, 0.5), lookupOf())).toBeNull();
  });
});

describe('autoAnchor', () => {
  const from = { x: 0, y: 0, w: 100, h: 100 };
  const at = (dx: number, dy: number) => ({ x: dx, y: dy, w: 100, h: 100 });
  const E = { x: 1, y: 0.5 };
  const W = { x: 0, y: 0.5 };
  const S = { x: 0.5, y: 1 };
  const N = { x: 0.5, y: 0 };

  it('picks the facing side for the 4 cardinal directions', () => {
    expect(autoAnchor(from, at(300, 0))).toEqual(E);
    expect(autoAnchor(from, at(-300, 0))).toEqual(W);
    expect(autoAnchor(from, at(0, 300))).toEqual(S);
    expect(autoAnchor(from, at(0, -300))).toEqual(N);
  });

  it('picks one of the two adjacent faces for the 4 diagonals', () => {
    expect([E, S]).toContainEqual(autoAnchor(from, at(300, 300)));
    expect([E, N]).toContainEqual(autoAnchor(from, at(300, -300)));
    expect([W, S]).toContainEqual(autoAnchor(from, at(-300, 300)));
    expect([W, N]).toContainEqual(autoAnchor(from, at(-300, -300)));
  });

  it('prefers the axis with the larger gap on diagonals', () => {
    expect(autoAnchor(from, at(1000, 300))).toEqual(E);
    expect(autoAnchor(from, at(300, 1000))).toEqual(S);
  });

  it('is rotation aware: the local side that faces the target in the world', () => {
    // Rotated 90deg clockwise, the local north face points east.
    const rotated = { ...from, rotation: Math.PI / 2 };
    expect(autoAnchor(rotated, at(300, 0))).toEqual(N);
  });

  it('handles overlapping and same-centre boxes without NaN', () => {
    const a = autoAnchor(from, at(30, 10));
    expect(Number.isFinite(a.x) && Number.isFinite(a.y)).toBe(true);
    const b = autoAnchor(from, from);
    expect(Number.isFinite(b.x) && Number.isFinite(b.y)).toBe(true);
  });
});

describe('routeElbow', () => {
  const end = (x: number, y: number, dir: number | null, box: RouteEnd['box'] = null): RouteEnd => ({
    point: { x, y },
    dir,
    box,
  });
  const box = (x: number, y: number, w = 100, h = 100) => ({ x, y, w, h });

  it('is a single straight segment for aligned facing faces', () => {
    const r = routeElbow(end(100, 50, 0, box(0, 0)), end(300, 50, 2, box(300, 0)));
    expect(r).toEqual([
      { x: 100, y: 50 },
      { x: 300, y: 50 },
    ]);
  });

  it('uses a Z (3 segments) for side-by-side with vertical offset, centred between', () => {
    const r = routeElbow(end(100, 50, 0, box(0, 0)), end(300, 150, 2, box(300, 100)));
    expect(r).toHaveLength(4);
    expect(orthogonal(r)).toBe(true);
    expect(r[1]!.x).toBeCloseTo(200, 6);
    expect(r[0]).toEqual({ x: 100, y: 50 });
    expect(r[3]).toEqual({ x: 300, y: 150 });
  });

  it('leaves and enters perpendicular to the attached faces', () => {
    // East face out, south face in? (bottom of B entered from below: dir 1)
    const r = routeElbow(end(100, 50, 0, box(0, 0)), end(350, 300, 3, box(300, 300)));
    expect(orthogonal(r)).toBe(true);
    // First segment horizontal heading east.
    expect(r[1]!.y).toBeCloseTo(r[0]!.y, 9);
    expect(r[1]!.x).toBeGreaterThan(r[0]!.x);
    // Last segment vertical heading south into the north face.
    const n = r.length;
    expect(r[n - 2]!.x).toBeCloseTo(r[n - 1]!.x, 9);
    expect(r[n - 2]!.y).toBeLessThan(r[n - 1]!.y);
  });

  it('respects the minimum stub on both ends', () => {
    // Faces only 30 apart: the turn must still be >= stub from each face.
    const r = routeElbow(end(100, 50, 0, box(0, 0)), end(130, 200, 2, box(130, 150)));
    expect(orthogonal(r)).toBe(true);
    expect(segLen(r, 0)).toBeGreaterThanOrEqual(ELBOW_STUB - 1e-9);
    expect(segLen(r, r.length - 2)).toBeGreaterThanOrEqual(ELBOW_STUB - 1e-9);
  });

  it('routes stacked boxes (south face to north face) with a Z', () => {
    const r = routeElbow(end(50, 100, 1, box(0, 0)), end(250, 300, 3, box(200, 300)));
    expect(orthogonal(r)).toBe(true);
    expect(r).toHaveLength(4);
    expect(r[1]!.x).toBeCloseTo(50, 9);
    expect(r[1]!.y).toBeGreaterThan(100);
  });

  it('goes around when the target is behind the exit face (C / U shapes)', () => {
    // A exits east, B sits to the WEST of A's face, entered at its east face.
    const a = box(300, 0);
    const b = box(0, 0);
    const r = routeElbow(end(400, 50, 0, a), end(100, 50, 0, b));
    expect(orthogonal(r)).toBe(true);
    expect(finite(r)).toBe(true);
    expect(r[1]!.x).toBeGreaterThan(400); // stub out of the east face first
    expect(r[r.length - 2]!.x).toBeGreaterThan(100); // enters B from the east
    // Must not cut through either box.
    for (let i = 0; i < r.length - 1; i++) {
      const p = r[i]!;
      const q = r[i + 1]!;
      const mx = (p.x + q.x) / 2;
      const my = (p.y + q.y) / 2;
      for (const bx of [a, b]) {
        const inside = mx > bx.x + 1 && mx < bx.x + bx.w - 1 && my > bx.y + 1 && my < bx.y + bx.h - 1;
        expect(inside).toBe(false);
      }
    }
  });

  it('handles diagonal placement with the fewest bends', () => {
    // East out, north in from below, B up-right: 1 bend L shape is not possible
    // with a 24 stub unless axes line up; allow <= 2 bends.
    const r = routeElbow(end(100, 150, 0, box(0, 100)), end(350, 100, 1, box(300, 0)));
    expect(orthogonal(r)).toBe(true);
    expect(r.length - 2).toBeLessThanOrEqual(2);
  });

  it('does not produce NaN for overlapping or coincident shapes', () => {
    const same = routeElbow(end(100, 50, 0, box(0, 0)), end(100, 50, 2, box(0, 0)));
    expect(finite(same)).toBe(true);
    const overlap = routeElbow(end(100, 50, 0, box(0, 0)), end(80, 70, 2, box(30, 20)));
    expect(finite(overlap)).toBe(true);
    expect(orthogonal(overlap)).toBe(true);
    const zero = routeElbow(end(5, 5, null), end(5, 5, null));
    expect(finite(zero)).toBe(true);
  });

  it('makes a single bend between two free points', () => {
    const r = routeElbow(end(0, 0, null), end(100, 60, null));
    expect(r).toHaveLength(3);
    expect(orthogonal(r)).toBe(true);
  });
});

describe('routeStraight / routeCurved', () => {
  it('straight is the two points', () => {
    expect(routeStraight({ x: 0, y: 0 }, { x: 5, y: 5 })).toHaveLength(2);
  });

  it('curved starts/ends exactly at the terminals and leaves along the face normal', () => {
    const c = routeCurved(
      { point: { x: 100, y: 50 }, dir: 0, box: null },
      { point: { x: 300, y: 250 }, dir: 3, box: null },
    );
    expect(c.points[0]).toEqual({ x: 100, y: 50 });
    expect(c.points[c.points.length - 1]!.x).toBeCloseTo(300, 9);
    expect(c.points[1]!.x).toBeGreaterThan(100);
    expect(finite(c.points)).toBe(true);
    expect(c.controls).toHaveLength(4);
  });

  it('is finite for coincident ends', () => {
    const c = routeCurved({ point: { x: 1, y: 1 }, dir: null, box: null }, { point: { x: 1, y: 1 }, dir: null, box: null });
    expect(finite(c.points)).toBe(true);
  });
});

describe('clipToShape', () => {
  it('clips a ray from a rect centre exactly onto its border', () => {
    const box = { x: 0, y: 0, w: 100, h: 60 };
    const c = { x: 50, y: 30 };
    const p = clipToShape(c, box, [c, { x: 400, y: 30 }]);
    expect(p.x).toBeCloseTo(100, 6);
    expect(p.y).toBeCloseTo(30, 6);
    const q = clipToShape(c, box, [c, { x: 50, y: -300 }]);
    expect(q.y).toBeCloseTo(0, 6);
    // Diagonal exits through the nearer face.
    const d = clipToShape(c, box, [c, { x: 250, y: 230 }]);
    expect(d.y).toBeCloseTo(60, 6);
    expect(d.x).toBeCloseTo(80, 6);
  });

  it('clips onto an ellipse boundary', () => {
    const box = { x: 0, y: 0, w: 200, h: 100, kind: 'ellipse' as const };
    const c = { x: 100, y: 50 };
    const e = clipToShape(c, box, [c, { x: 500, y: 50 }]);
    expect(e.x).toBeCloseTo(200, 6);
    const diag = clipToShape(c, box, [c, { x: 300, y: 150 }]);
    const nx = (diag.x - 100) / 100;
    const ny = (diag.y - 50) / 50;
    expect(Math.hypot(nx, ny)).toBeCloseTo(1, 6);
  });

  it('clips a rotated rect on its rotated border', () => {
    const box = { x: 0, y: 0, w: 100, h: 20, rotation: Math.PI / 2 }; // visually 20 wide, 100 tall about (50,10)
    const c = { x: 50, y: 10 };
    const p = clipToShape(c, box, [c, { x: 50, y: 400 }]);
    expect(p.y).toBeCloseTo(60, 6);
    const q = clipToShape(c, box, [c, { x: 400, y: 10 }]);
    expect(q.x).toBeCloseTo(60, 6);
  });

  it('leaves a point already on the border alone', () => {
    const box = { x: 0, y: 0, w: 100, h: 60 };
    const p = clipToShape({ x: 100, y: 30 }, box, [{ x: 100, y: 30 }, { x: 300, y: 30 }]);
    expect(p).toEqual({ x: 100, y: 30 });
  });
});

describe('arrowheadTransform', () => {
  it('uses the last segment direction at the end', () => {
    const route = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ];
    const h = arrowheadTransform(route, 'end');
    expect(h).toEqual({ x: 100, y: 100, angle: Math.PI / 2 });
  });

  it('points away from the line at the start', () => {
    const route = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ];
    const h = arrowheadTransform(route, 'start');
    expect(h.x).toBe(0);
    expect(Math.abs(h.angle)).toBeCloseTo(Math.PI, 9);
  });

  it('skips zero-length trailing segments', () => {
    const h = arrowheadTransform(
      [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
        { x: 10, y: 10 },
      ],
      'end',
    );
    expect(h.angle).toBeCloseTo(Math.PI / 4, 9);
  });

  it('is finite for a degenerate single-point route', () => {
    const h = arrowheadTransform([{ x: 1, y: 1 }], 'end');
    expect(Number.isFinite(h.angle)).toBe(true);
  });

  it('matches the final segment of a real routed arrow', () => {
    const a = geo('a', 0, 0, 100, 100);
    const b = geo('b', 300, 120, 100, 100);
    const route = routeFor(arrow(bound('a', 0.5, 0.5, true), bound('b', 0.5, 0.5, true), 'elbow'), lookupOf(a, b));
    const h = arrowheadTransform(route, 'end');
    const p = route[route.length - 2]!;
    const q = route[route.length - 1]!;
    expect(h.angle).toBeCloseTo(Math.atan2(q.y - p.y, q.x - p.x), 9);
  });
});

describe('routeFor / resolveArrow', () => {
  it('auto-anchors follow the other shape and clip to borders (straight)', () => {
    const a = geo('a', 0, 0, 100, 100);
    const b = geo('b', 300, 0, 100, 100);
    const route = routeFor(arrow(bound('a', 0.5, 0.5, true), bound('b', 0.5, 0.5, true)), lookupOf(a, b));
    expect(route[0]!.x).toBeCloseTo(100, 6);
    expect(route[route.length - 1]!.x).toBeCloseTo(300, 6);
    expect(route[0]!.y).toBeCloseTo(50, 6);
  });

  it('re-picks the anchor when a shape moves', () => {
    const a = geo('a', 0, 0, 100, 100);
    const arr = arrow(bound('a', 1, 0.5, true), { kind: 'point', x: 50, y: 500 });
    const r = resolveArrow(arr, lookupOf(a));
    expect(r.start).toMatchObject({ kind: 'bound', anchor: { x: 0.5, y: 1 } });
  });

  it('keeps pinned anchors fixed', () => {
    const a = geo('a', 0, 0, 100, 100);
    const arr = arrow(bound('a', 0, 0, false), { kind: 'point', x: 500, y: 500 });
    const r = resolveArrow(arr, lookupOf(a));
    expect(r.start).toMatchObject({ anchor: { x: 0, y: 0 } });
    expect(r.route[0]).toEqual({ x: 0, y: 0 });
  });

  it('stops exactly on an ellipse border', () => {
    const a = geo('a', 0, 0, 200, 100, { geo: 'ellipse' });
    const route = routeFor(arrow(bound('a', 0.5, 0.5, false), { kind: 'point', x: 600, y: 50 }), lookupOf(a));
    expect(route[0]!.x).toBeCloseTo(200, 6);
    expect(route[0]!.y).toBeCloseTo(50, 6);
  });

  it('falls back to the cached route when a target is missing', () => {
    const arr = { ...arrow(bound('gone', 0.5, 0.5), { kind: 'point', x: 100, y: 0 }), route: [{ x: 10, y: 10 }, { x: 100, y: 0 }] };
    const r = resolveArrow(arr, lookupOf());
    expect(r.start).toEqual({ kind: 'point', x: 10, y: 10 });
    expect(finite(r.route)).toBe(true);
  });

  it('elbow between two auto-bound boxes leaves perpendicular and stays finite for all layouts', () => {
    const a = geo('a', 0, 0, 100, 100);
    for (const [dx, dy] of [
      [300, 0],
      [-300, 0],
      [0, 300],
      [0, -300],
      [300, 300],
      [-300, 300],
      [300, -300],
      [-300, -300],
      [50, 50],
      [0, 0],
    ] as const) {
      const b = geo('b', dx, dy, 100, 100);
      const route = routeFor(arrow(bound('a', 0.5, 0.5, true), bound('b', 0.5, 0.5, true), 'elbow'), lookupOf(a, b));
      expect(finite(route)).toBe(true);
      expect(orthogonal(route)).toBe(true);
    }
  });

  it('elbow from a rotated shape leaves perpendicular to the rotated face', () => {
    // 90deg: local east face now faces south.
    const a = geo('a', 0, 0, 100, 100, { rotation: Math.PI / 2 });
    const route = routeFor(arrow(bound('a', 1, 0.5, false), { kind: 'point', x: 400, y: 400 }, 'elbow'), lookupOf(a));
    expect(route[0]!.x).toBeCloseTo(50, 6);
    expect(route[0]!.y).toBeCloseTo(100, 6);
    expect(route[1]!.x).toBeCloseTo(50, 6);
    expect(route[1]!.y).toBeGreaterThan(100);
  });
});

describe('rerouteArrowsFor / installArrowSync', () => {
  async function setup() {
    const { createEmptyDoc, createStore } = await import('@/core/store');
    const { rerouteArrowsFor, installArrowSync } = await import('@/tools/arrow');
    const store = createStore(createEmptyDoc());
    const a = store.transact('t', (tx) => tx.add(geo('sa', 0, 0, 100, 100) as Partial<Shape> & { type: 'geo' }));
    const b = store.transact('t', (tx) => tx.add(geo('sb', 300, 0, 100, 100) as Partial<Shape> & { type: 'geo' }));
    const arr = store.transact('t', (tx) =>
      tx.add(arrow(bound(a.id, 0.5, 0.5, true), bound(b.id, 0.5, 0.5, true)) as Partial<Shape> & { type: 'arrow' }),
    );
    return { store, a, b, arr, rerouteArrowsFor, installArrowSync };
  }

  it('reroutes bound arrows in one transaction and is a no-op when unchanged', async () => {
    const { store, a, arr, rerouteArrowsFor } = await setup();
    expect(rerouteArrowsFor(store, [a.id])).toEqual([arr.id]);
    expect(rerouteArrowsFor(store, [a.id])).toEqual([]);
    store.transact('move', (tx) => tx.update(a.id, { y: 500 }));
    const before = store.version;
    expect(rerouteArrowsFor(store, [a.id])).toEqual([arr.id]);
    expect(store.version).toBe(before + 1);
    const r = (store.get(arr.id) as ArrowShape).route as Vec[];
    expect(r[0]!.y).toBeGreaterThan(100); // now leaves the facing (top/east-ish) side of the moved shape
  });

  it('sync follows moves and converts terminals to points on delete', async () => {
    const { store, a, b, arr, installArrowSync } = await setup();
    installArrowSync(store);
    store.transact('move', (tx) => tx.update(b.id, { x: 600 }));
    const r = (store.get(arr.id) as ArrowShape).route as Vec[];
    expect(r[r.length - 1]!.x).toBeCloseTo(600, 6);
    store.transact('del', (tx) => tx.remove(a.id));
    const after = store.get(arr.id) as ArrowShape;
    expect(after.start.kind).toBe('point');
    expect(after.start).toMatchObject({ x: 100, y: 50 });
    expect(after.end.kind).toBe('bound');
  });
});
