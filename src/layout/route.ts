/**
 * Arrow routing and binding maths. Pure: no DOM, no renderer.
 *
 * Contract with render/shapes/arrow.ts
 * ------------------------------------
 * `ArrowShape.route` is a world-coordinate POLYLINE and is all the renderer
 * needs. For every routing mode it already has the ends clipped to the bound
 * shapes' borders:
 *   - straight: 2 points.
 *   - elbow:    the corner points of an orthogonal path (all segments
 *               axis-aligned, bound ends leave perpendicular to their face).
 *   - curved:   a cubic Bezier SAMPLED into CURVE_SAMPLES+1 points, so the
 *               renderer can draw it with plain lineTo calls. `routeCurved`
 *               also returns the 4 Bezier control points if a backend prefers
 *               to draw a true curve.
 * Arrowheads: use `arrowheadTransform(route, end)` — tip position + angle.
 *
 * Direction indices used internally: 0 = east, 1 = south, 2 = west, 3 = north
 * (y-down world, so these run clockwise).
 */

import type { ArrowShape, ArrowTerminal, Rect, Shape, ShapeId, Vec } from '@/core/types';
import { rotatedBounds, rotatePoint, segmentIntersectsRect, toWorld } from '@/core/geometry';
import { getShapeUtil, hasShapeUtil } from '@/render/shapes/index';

// ---------------------------------------------------------------------------
// Types & constants
// ---------------------------------------------------------------------------

/** Anything with a box and optional rotation (radians, clockwise about centre). */
export interface BoxLike {
  x: number;
  y: number;
  w: number;
  h: number;
  rotation?: number;
}

export type ClipKind = 'rect' | 'ellipse' | 'diamond';

export interface ClipBox extends BoxLike {
  kind?: ClipKind;
}

/** The only thing routing needs from the store. */
export interface ShapeLookup {
  get(id: ShapeId): Shape | undefined;
}

/** Minimum length of the perpendicular run out of a bound face before turning. */
export const ELBOW_STUB = 24;
/** Number of segments a curved route is sampled into. */
export const CURVE_SAMPLES = 32;

const HALF_PI = Math.PI / 2;
const DIR_VECS: readonly Vec[] = [
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 0, y: -1 },
];
const SIDE_ANCHORS: readonly Vec[] = [
  { x: 1, y: 0.5 },
  { x: 0.5, y: 1 },
  { x: 0, y: 0.5 },
  { x: 0.5, y: 0 },
];

// ---------------------------------------------------------------------------
// Boxes and anchors
// ---------------------------------------------------------------------------

export function boxOf(shape: BoxLike): BoxLike {
  return { x: shape.x, y: shape.y, w: shape.w, h: shape.h, rotation: shape.rotation ?? 0 };
}

function centerOf(b: BoxLike): Vec {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

/** World AABB of a (possibly rotated) box. */
export function worldAabb(b: BoxLike): Rect {
  return rotatedBounds({ x: b.x, y: b.y, w: b.w, h: b.h }, b.rotation ?? 0);
}

/** Normalised anchor -> world point, honouring the target's rotation. */
export function anchorToWorld(shape: BoxLike, anchor: Vec): Vec {
  const rot = shape.rotation ?? 0;
  const local = { x: anchor.x * shape.w, y: anchor.y * shape.h };
  return toWorld({ x: shape.x, y: shape.y, w: shape.w, h: shape.h, rotation: rot } as Shape, local);
}

/** Normalised anchors a shape offers; falls back to edge midpoints + centre. */
export function anchorsOf(shape: Shape): Vec[] {
  if (hasShapeUtil(shape.type)) {
    try {
      const a = getShapeUtil(shape.type).anchors(shape as never);
      if (Array.isArray(a) && a.length > 0) return a;
    } catch {
      /* fall through to defaults */
    }
  }
  return [...SIDE_ANCHORS, { x: 0.5, y: 0.5 }];
}

/** The border shape used for clipping, by shape. */
export function clipKindOf(shape: Shape): ClipKind {
  if (shape.type === 'geo') {
    if (shape.geo === 'ellipse') return 'ellipse';
    if (shape.geo === 'diamond') return 'diamond';
  }
  return 'rect';
}

export function clipBoxOf(shape: Shape): ClipBox {
  return { ...boxOf(shape), kind: clipKindOf(shape) };
}

/** Shapes arrows may bind to. */
export function isBindable(shape: Shape): boolean {
  return shape.type !== 'arrow' && shape.type !== 'line' && shape.type !== 'draw' && shape.type !== 'group';
}

/**
 * World point of a terminal, or null when it is bound to a shape that no longer
 * exists. Uses the stored anchor (for `auto` terminals the stored anchor is the
 * last computed one; `resolveArrow` refreshes it).
 */
export function resolveTerminal(terminal: ArrowTerminal, store: ShapeLookup): Vec | null {
  if (terminal.kind === 'point') return { x: terminal.x, y: terminal.y };
  const target = store.get(terminal.shape);
  if (!target) return null;
  return anchorToWorld(target, terminal.anchor);
}

// ---------------------------------------------------------------------------
// Direction helpers
// ---------------------------------------------------------------------------

/** Side (0..3) of the box an anchor sits on, in LOCAL space; -1 for the centre. */
export function anchorSide(anchor: Vec): number {
  const dx = anchor.x - 0.5;
  const dy = anchor.y - 0.5;
  if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return -1;
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 0 : 2;
  return dy > 0 ? 1 : 3;
}

const mod4 = (n: number): number => ((n % 4) + 4) % 4;

/** Local side + shape rotation -> nearest world cardinal direction index. */
function worldDirOfSide(side: number, rotation: number): number {
  return mod4(Math.round(side + rotation / HALF_PI));
}

/** World direction index -> local side for a shape with `rotation`. */
function localSideOfWorldDir(dir: number, rotation: number): number {
  return mod4(Math.round(dir - rotation / HALF_PI));
}

/** Cardinal direction pointing most nearly from `a` to `b` (horizontal on ties). */
function dominantDir(a: Vec, b: Vec): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 0 : 2;
  return dy > 0 ? 1 : 3;
}

/**
 * Pick the anchor on `from` that gives the cleanest connection to `to`: the
 * midpoint of the side facing it. Boxes separated on one axis connect across
 * that axis; separated on both (diagonal) connect across the larger gap;
 * overlapping boxes fall back to the centre-to-centre direction.
 */
export function autoAnchor(fromBox: BoxLike, toBox: BoxLike): Vec {
  const a = worldAabb(fromBox);
  const b = worldAabb(toBox);
  const gapX = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
  const gapY = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
  const ca = centerOf(a);
  const cb = centerOf(b);

  let horizontal: boolean;
  if (gapX > 0 && gapY > 0) horizontal = gapX >= gapY;
  else if (gapX > 0) horizontal = true;
  else if (gapY > 0) horizontal = false;
  else horizontal = Math.abs(cb.x - ca.x) >= Math.abs(cb.y - ca.y);

  let dir: number;
  if (horizontal) dir = cb.x - ca.x >= 0 ? 0 : 2;
  else dir = cb.y - ca.y > 0 ? 1 : 3;
  const side = localSideOfWorldDir(dir, fromBox.rotation ?? 0);
  const s = SIDE_ANCHORS[side] as Vec;
  return { x: s.x, y: s.y };
}

// ---------------------------------------------------------------------------
// Straight
// ---------------------------------------------------------------------------

export function routeStraight(a: Vec, b: Vec): Vec[] {
  return [
    { x: a.x, y: a.y },
    { x: b.x, y: b.y },
  ];
}

// ---------------------------------------------------------------------------
// Curved
// ---------------------------------------------------------------------------

export interface RouteEnd {
  point: Vec;
  /** Outward cardinal direction index at this end, or null when free. */
  dir: number | null;
  /** World AABB of the attached shape (obstacle), or null for free points. */
  box: Rect | null;
}

export interface CurvedRoute {
  /** Sampled polyline, CURVE_SAMPLES + 1 points. */
  points: Vec[];
  /** Cubic Bezier control polygon [start, c1, c2, end]. */
  controls: [Vec, Vec, Vec, Vec];
}

export function routeCurved(a: RouteEnd, b: RouteEnd): CurvedRoute {
  const d = Math.hypot(b.point.x - a.point.x, b.point.y - a.point.y);
  const k = Math.max(d * 0.4, Math.min(d, 24));
  const da = DIR_VECS[a.dir ?? dominantDir(a.point, b.point)] as Vec;
  const db = DIR_VECS[b.dir ?? dominantDir(b.point, a.point)] as Vec;
  const c1 = { x: a.point.x + da.x * k, y: a.point.y + da.y * k };
  const c2 = { x: b.point.x + db.x * k, y: b.point.y + db.y * k };
  const points: Vec[] = [];
  for (let i = 0; i <= CURVE_SAMPLES; i++) {
    const t = i / CURVE_SAMPLES;
    const u = 1 - t;
    const w0 = u * u * u;
    const w1 = 3 * u * u * t;
    const w2 = 3 * u * t * t;
    const w3 = t * t * t;
    points.push({
      x: w0 * a.point.x + w1 * c1.x + w2 * c2.x + w3 * b.point.x,
      y: w0 * a.point.y + w1 * c1.y + w2 * c2.y + w3 * b.point.y,
    });
  }
  return { points, controls: [{ ...a.point }, c1, c2, { ...b.point }] };
}

// ---------------------------------------------------------------------------
// Elbow
// ---------------------------------------------------------------------------

/** Distance along `dir` from `p` until it leaves `box` (0 if already outside). */
function exitDistance(p: Vec, dir: number, box: Rect | null): number {
  if (!box) return 0;
  const v = DIR_VECS[dir] as Vec;
  if (p.x < box.x || p.x > box.x + box.w || p.y < box.y || p.y > box.y + box.h) return 0;
  if (v.x > 0) return box.x + box.w - p.x;
  if (v.x < 0) return p.x - box.x;
  if (v.y > 0) return box.y + box.h - p.y;
  return p.y - box.y;
}

function stubPoint(e: RouteEnd, stub: number): Vec {
  if (e.dir === null) return { ...e.point };
  const v = DIR_VECS[e.dir] as Vec;
  const len = exitDistance(e.point, e.dir, e.box) + stub;
  return { x: e.point.x + v.x * len, y: e.point.y + v.y * len };
}

function uniqSorted(vals: number[]): number[] {
  const s = vals.filter(Number.isFinite).sort((p, q) => p - q);
  const out: number[] = [];
  for (const v of s) if (out.length === 0 || v - (out[out.length - 1] as number) > 1e-9) out.push(v);
  return out;
}

function nearestIndex(arr: number[], v: number): number {
  let best = 0;
  let bd = Infinity;
  for (let i = 0; i < arr.length; i++) {
    const d = Math.abs((arr[i] as number) - v);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

function simplifyPolyline(pts: Vec[]): Vec[] {
  const out: Vec[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 1e-9 && Math.abs(last.y - p.y) < 1e-9) continue;
    out.push({ x: p.x, y: p.y });
  }
  // Drop collinear interior points.
  let i = 1;
  while (i < out.length - 1) {
    const a = out[i - 1] as Vec;
    const b = out[i] as Vec;
    const c = out[i + 1] as Vec;
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    const scale = Math.max(Math.hypot(b.x - a.x, b.y - a.y) * Math.hypot(c.x - b.x, c.y - b.y), 1e-12);
    if (Math.abs(cross) / scale < 1e-9) out.splice(i, 1);
    else i++;
  }
  return out;
}

interface Cost {
  bends: number;
  len: number;
}
const better = (a: Cost, b: Cost): boolean => a.bends < b.bends || (a.bends === b.bends && a.len < b.len - 1e-9);

/**
 * Orthogonal path search over the sparse grid formed by the interesting x and
 * y coordinates (stub points, inflated obstacle edges, midlines). Minimises
 * bends first, then length. Returns grid-node corner points from `from` to
 * `to`, or null if blocked.
 */
function searchOrthogonal(
  from: Vec,
  fromDir: number | null,
  to: Vec,
  toDir: number | null,
  xs: number[],
  ys: number[],
  obstacles: Rect[],
): Vec[] | null {
  const nx = xs.length;
  const ny = ys.length;
  const node = (ix: number, iy: number): number => ix * ny + iy;
  const NONE = 4;
  const stateCount = nx * ny * 5;
  const cost: Array<Cost | undefined> = new Array(stateCount);
  const prev = new Int32Array(stateCount).fill(-1);
  const done = new Uint8Array(stateCount);

  const startNode = node(nearestIndex(xs, from.x), nearestIndex(ys, from.y));
  const goalNode = node(nearestIndex(xs, to.x), nearestIndex(ys, to.y));
  const startState = startNode * 5 + (fromDir ?? NONE);
  cost[startState] = { bends: 0, len: 0 };

  const blocked = (a: Vec, b: Vec): boolean => {
    for (const o of obstacles) if (segmentIntersectsRect(a, b, o)) return true;
    return false;
  };

  // Tiny binary heap of state indices keyed by cost.
  const heap: number[] = [startState];
  const less = (i: number, j: number): boolean => better(cost[i] as Cost, cost[j] as Cost);
  const push = (s: number): void => {
    heap.push(s);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i] as number, heap[p] as number)) break;
      [heap[i], heap[p]] = [heap[p] as number, heap[i] as number];
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0] as number;
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l] as number, heap[m] as number)) m = l;
        if (r < heap.length && less(heap[r] as number, heap[m] as number)) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m] as number, heap[i] as number];
        i = m;
      }
    }
    return top;
  };

  while (heap.length > 0) {
    const s = pop();
    if (done[s]) continue;
    done[s] = 1;
    const nodeId = Math.floor(s / 5);
    const dir = s % 5;
    const ix = Math.floor(nodeId / ny);
    const iy = nodeId % ny;
    const c = cost[s] as Cost;
    for (let d = 0; d < 4; d++) {
      if (dir !== NONE && d === mod4(dir + 2)) continue; // no U-turns
      const jx = ix + (d === 0 ? 1 : d === 2 ? -1 : 0);
      const jy = iy + (d === 1 ? 1 : d === 3 ? -1 : 0);
      if (jx < 0 || jx >= nx || jy < 0 || jy >= ny) continue;
      const pa = { x: xs[ix] as number, y: ys[iy] as number };
      const pb = { x: xs[jx] as number, y: ys[jy] as number };
      if (blocked(pa, pb)) continue;
      const ns = node(jx, jy) * 5 + d;
      const nc: Cost = {
        bends: c.bends + (dir !== NONE && d !== dir ? 1 : 0),
        len: c.len + Math.abs(pb.x - pa.x) + Math.abs(pb.y - pa.y),
      };
      const old = cost[ns];
      if (!old || better(nc, old)) {
        cost[ns] = nc;
        prev[ns] = s;
        push(ns);
      }
    }
  }

  // Pick the best arrival at the goal; arriving off-axis costs the final bend.
  let bestState = -1;
  let bestCost: Cost | null = null;
  const wantTravel = toDir === null ? null : mod4(toDir + 2); // travel direction INTO the face
  for (let d = 0; d < 5; d++) {
    const s = goalNode * 5 + d;
    const c = cost[s];
    if (!c) continue;
    if (wantTravel !== null && d === mod4(wantTravel + 2)) continue; // would double back over the final stub
    const total: Cost = {
      bends: c.bends + (wantTravel !== null && d !== NONE && d !== wantTravel ? 1 : 0),
      len: c.len,
    };
    if (bestCost === null || better(total, bestCost)) {
      bestCost = total;
      bestState = s;
    }
  }
  if (bestState < 0) return null;

  const pts: Vec[] = [];
  for (let s = bestState; s >= 0; s = prev[s] as number) {
    const nid = Math.floor(s / 5);
    pts.push({ x: xs[Math.floor(nid / ny)] as number, y: ys[nid % ny] as number });
  }
  pts.reverse();
  return pts;
}

/** Centre interior "Z" segments between their neighbours when that stays clear. */
function centreZSegments(pts: Vec[], obstacles: Rect[]): Vec[] {
  const out = pts.map((p) => ({ ...p }));
  for (let i = 1; i < out.length - 2; i++) {
    const a = out[i - 1] as Vec;
    const b = out[i] as Vec;
    const c = out[i + 1] as Vec;
    const d = out[i + 2] as Vec;
    const vertical = Math.abs(b.x - c.x) < 1e-9; // segment b-c vertical
    const horizontal = Math.abs(b.y - c.y) < 1e-9;
    if (vertical && Math.abs(a.y - b.y) < 1e-9 && Math.abs(c.y - d.y) < 1e-9) {
      if ((b.x - a.x) * (d.x - c.x) <= 0) continue; // not monotone: a "U", leave it
      const mid = (a.x + d.x) / 2;
      const nb = { x: mid, y: b.y };
      const nc = { x: mid, y: c.y };
      if (![[a, nb], [nb, nc], [nc, d]].some(([p, q]) => obstacles.some((o) => segmentIntersectsRect(p as Vec, q as Vec, o)))) {
        out[i] = nb;
        out[i + 1] = nc;
      }
    } else if (horizontal && Math.abs(a.x - b.x) < 1e-9 && Math.abs(c.x - d.x) < 1e-9) {
      if ((b.y - a.y) * (d.y - c.y) <= 0) continue;
      const mid = (a.y + d.y) / 2;
      const nb = { x: b.x, y: mid };
      const nc = { x: c.x, y: mid };
      if (![[a, nb], [nb, nc], [nc, d]].some(([p, q]) => obstacles.some((o) => segmentIntersectsRect(p as Vec, q as Vec, o)))) {
        out[i] = nb;
        out[i + 1] = nc;
      }
    }
  }
  return out;
}

/**
 * Orthogonal route. Bound ends (dir !== null) leave perpendicular to their face
 * and run at least `stub` before turning; the fewest bends that satisfy this
 * are used, avoiding the two attached shapes where possible.
 */
export function routeElbow(a: RouteEnd, b: RouteEnd, stub: number = ELBOW_STUB): Vec[] {
  const s = a.point;
  const e = b.point;
  const ra = stubPoint(a, stub);
  const rb = stubPoint(b, stub);

  const startDir = a.dir ?? null;
  const endDir = b.dir ?? null;

  const xsRaw = [ra.x, rb.x, (ra.x + rb.x) / 2];
  const ysRaw = [ra.y, rb.y, (ra.y + rb.y) / 2];
  const obstacles: Rect[] = [];
  for (const box of [a.box, b.box]) {
    if (!box || box.w <= 0 || box.h <= 0) continue;
    xsRaw.push(box.x - stub, box.x + box.w + stub);
    ysRaw.push(box.y - stub, box.y + box.h + stub);
    obstacles.push(shrink(box, 0.5));
  }
  const xs = uniqSorted(xsRaw);
  const ys = uniqSorted(ysRaw);

  let core = searchOrthogonal(ra, startDir, rb, endDir, xs, ys, obstacles);
  if (!core) core = searchOrthogonal(ra, startDir, rb, endDir, xs, ys, []);
  if (!core) core = [ra, { x: rb.x, y: ra.y }, rb];
  core = centreZSegments(core, obstacles);

  return simplifyPolyline([s, ...core, e]);
}

function shrink(r: Rect, by: number): Rect {
  const w = Math.max(r.w - 2 * by, 0);
  const h = Math.max(r.h - 2 * by, 0);
  return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h };
}

// ---------------------------------------------------------------------------
// Clipping
// ---------------------------------------------------------------------------

/** 1 on the border, <1 inside, >1 outside (in the shape's normalised local frame). */
function borderMetric(p: Vec, box: ClipBox): number {
  const c = centerOf(box);
  const q = rotatePoint(p, c, -(box.rotation ?? 0));
  const hw = box.w / 2;
  const hh = box.h / 2;
  if (hw <= 0 || hh <= 0) return Infinity;
  const nx = Math.abs(q.x - c.x) / hw;
  const ny = Math.abs(q.y - c.y) / hh;
  switch (box.kind ?? 'rect') {
    case 'ellipse':
      return Math.hypot(nx, ny);
    case 'diamond':
      return nx + ny;
    default:
      return Math.max(nx, ny);
  }
}

const BORDER_EPS = 1e-7;

/**
 * Walk `route` (which STARTS at `point`) and return the first place it leaves
 * the shape, plus the index of the first route vertex strictly outside.
 */
function exitOf(point: Vec, box: ClipBox, route: readonly Vec[]): { point: Vec; next: number } | null {
  if (borderMetric(point, box) >= 1 - BORDER_EPS) return null; // already on/outside the border
  let a = point;
  for (let i = 1; i < route.length; i++) {
    const b = route[i] as Vec;
    if (borderMetric(b, box) >= 1) {
      let lo = 0;
      let hi = 1;
      for (let k = 0; k < 60; k++) {
        const mid = (lo + hi) / 2;
        const m = { x: a.x + (b.x - a.x) * mid, y: a.y + (b.y - a.y) * mid };
        if (borderMetric(m, box) < 1) lo = mid;
        else hi = mid;
      }
      return { point: { x: a.x + (b.x - a.x) * hi, y: a.y + (b.y - a.y) * hi }, next: i };
    }
    a = b;
  }
  return null;
}

/**
 * Where a bound endpoint should visually land: the point on the shape's BORDER
 * where `route` (starting at `point`) first exits it. A point already on or
 * outside the border is returned unchanged.
 */
export function clipToShape(point: Vec, box: ClipBox, route: readonly Vec[]): Vec {
  const hit = exitOf(point, box, [point, ...route.slice(1)]);
  return hit ? hit.point : { x: point.x, y: point.y };
}

/** Trim the START of a route to the border of `box`. Returns a new array. */
export function clipRouteStart(route: readonly Vec[], box: ClipBox): Vec[] {
  const first = route[0];
  if (!first || route.length < 2) return route.slice();
  const hit = exitOf(first, box, route);
  if (!hit) return route.slice();
  return [hit.point, ...route.slice(hit.next)];
}

// ---------------------------------------------------------------------------
// Arrowheads
// ---------------------------------------------------------------------------

export interface HeadTransform {
  /** Tip of the arrowhead (the route's endpoint). */
  x: number;
  y: number;
  /** Radians; direction the head POINTS (away from the line body). */
  angle: number;
}

export function arrowheadTransform(route: readonly Vec[], end: 'start' | 'end'): HeadTransform {
  const n = route.length;
  if (n === 0) return { x: 0, y: 0, angle: 0 };
  const tip = (end === 'end' ? route[n - 1] : route[0]) as Vec;
  // Use the nearest non-degenerate segment so zero-length tails don't give NaN.
  for (let i = 1; i < n; i++) {
    const from = (end === 'end' ? route[n - 1 - i] : route[i]) as Vec;
    const dx = tip.x - from.x;
    const dy = tip.y - from.y;
    if (Math.hypot(dx, dy) > 1e-9) return { x: tip.x, y: tip.y, angle: Math.atan2(dy, dx) };
  }
  return { x: tip.x, y: tip.y, angle: end === 'end' ? 0 : Math.PI };
}

// ---------------------------------------------------------------------------
// Top level
// ---------------------------------------------------------------------------

export interface ResolvedArrow {
  route: Vec[];
  /** Terminals with `auto` anchors refreshed. */
  start: ArrowTerminal;
  end: ArrowTerminal;
}

interface EndState {
  shape: Shape | null;
  terminal: ArrowTerminal;
  point: Vec;
}

function fallbackPoints(arrow: ArrowShape): [Vec, Vec] {
  const r = arrow.route;
  if (r && r.length >= 2) return [r[0] as Vec, r[r.length - 1] as Vec];
  return [
    { x: arrow.x, y: arrow.y },
    { x: arrow.x + arrow.w, y: arrow.y + arrow.h },
  ];
}

function pointBox(p: Vec): BoxLike {
  return { x: p.x, y: p.y, w: 0, h: 0, rotation: 0 };
}

/** Resolve both terminals (refreshing auto anchors), route, clip. */
export function resolveArrow(arrow: ArrowShape, store: ShapeLookup): ResolvedArrow {
  const [fbStart, fbEnd] = fallbackPoints(arrow);

  const prep = (t: ArrowTerminal, fb: Vec): EndState => {
    if (t.kind === 'point') return { shape: null, terminal: t, point: { x: t.x, y: t.y } };
    const shape = store.get(t.shape);
    if (!shape) return { shape: null, terminal: { kind: 'point', x: fb.x, y: fb.y }, point: fb };
    return { shape, terminal: t, point: anchorToWorld(shape, t.anchor) };
  };
  const s = prep(arrow.start, fbStart);
  const e = prep(arrow.end, fbEnd);

  // What each end should aim at when choosing its own auto anchor.
  const aimBox = (o: EndState): BoxLike => {
    if (o.shape && o.terminal.kind === 'bound' && o.terminal.auto) return boxOf(o.shape);
    return pointBox(o.point);
  };
  const refresh = (me: EndState, other: EndState): void => {
    if (!me.shape || me.terminal.kind !== 'bound' || !me.terminal.auto) return;
    const anchor = autoAnchor(boxOf(me.shape), aimBox(other));
    me.terminal = { ...me.terminal, anchor };
    me.point = anchorToWorld(me.shape, anchor);
  };
  // Pinned ends are fixed points; resolve autos against the pinned ones first.
  refresh(s, e);
  refresh(e, s);

  const endInfo = (me: EndState, other: EndState): RouteEnd => {
    if (!me.shape || me.terminal.kind !== 'bound') return { point: me.point, dir: null, box: null };
    const side = anchorSide(me.terminal.anchor);
    const dir =
      side >= 0 ? worldDirOfSide(side, me.shape.rotation) : dominantDir(me.point, other.point);
    return { point: me.point, dir, box: worldAabb(me.shape) };
  };

  const a = endInfo(s, e);
  const b = endInfo(e, s);

  let route: Vec[];
  switch (arrow.routing) {
    case 'elbow': {
      route = routeElbow(a, b);
      break;
    }
    case 'curved':
      route = routeCurved(a, b).points;
      break;
    default:
      route = routeStraight(a.point, b.point);
  }

  if (s.shape) route = clipRouteStart(route, clipBoxOf(s.shape));
  if (e.shape) route = clipRouteStart(route.slice().reverse(), clipBoxOf(e.shape)).reverse();

  return { route, start: s.terminal, end: e.terminal };
}

/** The top-level entry: the clipped world-coordinate polyline for `arrow`. */
export function routeFor(arrow: ArrowShape, store: ShapeLookup): Vec[] {
  return resolveArrow(arrow, store).route;
}

/** Tight bounding box of a route (zero rect for an empty one). */
export function routeBounds(route: readonly Vec[]): Rect {
  if (route.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of route) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
