/**
 * Geometry primitives.
 *
 * STUB. Owned by the `geometry` agent. Signatures frozen.
 * Pure functions only — this module is the most heavily unit-tested in the app.
 */

import type { InkPoint, Rect, Shape, Vec } from '@/core/types';
import { hasShapeUtil, getShapeUtil } from '@/render/shapes/index';

// -- rects ------------------------------------------------------------------

/** Normalises negative w/h so the result always satisfies w,h >= 0 (see Rect). */
export function rectOf(x: number, y: number, w: number, h: number): Rect {
  let rx = x;
  let ry = y;
  let rw = w;
  let rh = h;
  if (rw < 0) {
    rx += rw;
    rw = -rw;
  }
  if (rh < 0) {
    ry += rh;
    rh = -rh;
  }
  return { x: rx, y: ry, w: rw, h: rh };
}

/** Touching edges count as intersecting (inclusive), which suits culling. */
export function rectIntersects(a: Rect, b: Rect): boolean {
  return !(a.x + a.w < b.x || b.x + b.w < a.x || a.y + a.h < b.y || b.y + b.h < a.y);
}

export function rectContains(a: Rect, b: Rect): boolean {
  return b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h;
}

export function rectContainsPoint(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

export function rectUnion(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.w, b.x + b.w);
  const y2 = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: x2 - x, h: y2 - y };
}

export function rectInflate(r: Rect, by: number): Rect {
  return {
    x: r.x - by,
    y: r.y - by,
    w: Math.max(r.w + 2 * by, 0),
    h: Math.max(r.h + 2 * by, 0),
  };
}

export function rectCenter(r: Rect): Vec {
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}

/** Union of many rects; returns a zero rect for an empty list. */
export function boundsOf(rects: readonly Rect[]): Rect {
  if (rects.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let acc = rects[0] as Rect;
  for (let i = 1; i < rects.length; i++) {
    acc = rectUnion(acc, rects[i] as Rect);
  }
  return acc;
}

/**
 * Union of shape world bounds, via their ShapeUtils.
 *
 * When no util is registered for a shape's type yet (earlier waves can land
 * before later ones), falls back to the rotated AABB of the shape's own
 * (x, y, w, h, rotation) rather than throwing — the whole point of this
 * function is that callers (spatial index rebuilds, selection bounds) can
 * call it unconditionally while the shape registry is still being filled in.
 * A util whose `bounds()` itself throws also falls back, for the same reason.
 */
export function shapesBounds(shapes: readonly Shape[]): Rect {
  const rects: Rect[] = [];
  for (const shape of shapes) {
    let rect: Rect | null = null;
    if (hasShapeUtil(shape.type)) {
      try {
        rect = getShapeUtil(shape.type).bounds(shape as never);
      } catch {
        rect = null;
      }
    }
    if (!rect) {
      rect = rotatedBounds({ x: shape.x, y: shape.y, w: shape.w, h: shape.h }, shape.rotation);
    }
    rects.push(rect);
  }
  return boundsOf(rects);
}

// -- rotation ---------------------------------------------------------------

/**
 * Rotates `p` about `origin` by `radians`, clockwise in this app's y-down
 * world space. (In a y-down space, the "standard" counter-clockwise rotation
 * matrix reads as clockwise to the viewer, which is exactly the convention
 * ShapeBase.rotation documents.)
 */
export function rotatePoint(p: Vec, origin: Vec, radians: number): Vec {
  const dx = p.x - origin.x;
  const dy = p.y - origin.y;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return {
    x: origin.x + dx * cos - dy * sin,
    y: origin.y + dx * sin + dy * cos,
  };
}

/** AABB of `r` rotated about its own centre. */
export function rotatedBounds(r: Rect, radians: number): Rect {
  const normalized = ((radians % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  if (normalized === 0) return { ...r };

  const center = rectCenter(r);
  const corners: Vec[] = [
    { x: r.x, y: r.y },
    { x: r.x + r.w, y: r.y },
    { x: r.x, y: r.y + r.h },
    { x: r.x + r.w, y: r.y + r.h },
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of corners) {
    const rp = rotatePoint(c, center, radians);
    if (rp.x < minX) minX = rp.x;
    if (rp.y < minY) minY = rp.y;
    if (rp.x > maxX) maxX = rp.x;
    if (rp.y > maxY) maxY = rp.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** World point -> the shape's unrotated local space, origin at (x, y). */
export function toLocal(shape: Shape, world: Vec): Vec {
  const center = { x: shape.x + shape.w / 2, y: shape.y + shape.h / 2 };
  const unrotated = rotatePoint(world, center, -shape.rotation);
  return { x: unrotated.x - shape.x, y: unrotated.y - shape.y };
}

/** Inverse of toLocal. */
export function toWorld(shape: Shape, local: Vec): Vec {
  const center = { x: shape.x + shape.w / 2, y: shape.y + shape.h / 2 };
  const unrotated = { x: local.x + shape.x, y: local.y + shape.y };
  return rotatePoint(unrotated, center, shape.rotation);
}

// -- distance / hit ---------------------------------------------------------

export function dist(a: Vec, b: Vec): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function distToSegment(p: Vec, a: Vec, b: Vec): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) return dist(p, a);
  let t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq;
  t = clamp(t, 0, 1);
  const proj = { x: a.x + abx * t, y: a.y + aby * t };
  return dist(p, proj);
}

export function distToPolyline(p: Vec, pts: readonly Vec[], closed: boolean): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return dist(p, pts[0] as Vec);
  let min = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = distToSegment(p, pts[i] as Vec, pts[i + 1] as Vec);
    if (d < min) min = d;
  }
  if (closed) {
    const d = distToSegment(p, pts[pts.length - 1] as Vec, pts[0] as Vec);
    if (d < min) min = d;
  }
  return min;
}

/** Standard ray-casting point-in-polygon test. Edges are treated as open. */
export function pointInPolygon(p: Vec, pts: readonly Vec[]): boolean {
  let inside = false;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const pi = pts[i] as Vec;
    const pj = pts[j] as Vec;
    const intersects = pi.y > p.y !== pj.y > p.y && p.x < ((pj.x - pi.x) * (p.y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

function onSegment(p: Vec, a: Vec, b: Vec): boolean {
  return Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y);
}

function orientation(a: Vec, b: Vec, c: Vec): number {
  const v = (b.y - a.y) * (c.x - b.x) - (b.x - a.x) * (c.y - b.y);
  if (Math.abs(v) < 1e-12) return 0;
  return v > 0 ? 1 : 2;
}

function segmentsIntersect(p1: Vec, p2: Vec, p3: Vec, p4: Vec): boolean {
  const o1 = orientation(p1, p2, p3);
  const o2 = orientation(p1, p2, p4);
  const o3 = orientation(p3, p4, p1);
  const o4 = orientation(p3, p4, p2);

  if (o1 !== o2 && o3 !== o4) return true;

  if (o1 === 0 && onSegment(p3, p1, p2)) return true;
  if (o2 === 0 && onSegment(p4, p1, p2)) return true;
  if (o3 === 0 && onSegment(p1, p3, p4)) return true;
  if (o4 === 0 && onSegment(p2, p3, p4)) return true;

  return false;
}

/** Does the segment a-b cross the rect? Used by the stroke-slicing eraser. */
export function segmentIntersectsRect(a: Vec, b: Vec, r: Rect): boolean {
  if (rectContainsPoint(r, a.x, a.y) || rectContainsPoint(r, b.x, b.y)) return true;

  const tl = { x: r.x, y: r.y };
  const tr = { x: r.x + r.w, y: r.y };
  const br = { x: r.x + r.w, y: r.y + r.h };
  const bl = { x: r.x, y: r.y + r.h };

  return (
    segmentsIntersect(a, b, tl, tr) ||
    segmentsIntersect(a, b, tr, br) ||
    segmentsIntersect(a, b, br, bl) ||
    segmentsIntersect(a, b, bl, tl)
  );
}

// -- curves / ink -----------------------------------------------------------

/**
 * Ramer-Douglas-Peucker. Called once on stroke commit, never per frame.
 * Pressure is "preserved" by construction: we only ever drop or keep whole
 * input points (never interpolate new ones), so every surviving point keeps
 * its original `.p` exactly.
 */
/**
 * Smooth the jitter out of a raw ink stroke.
 *
 * A digitiser reports a noisy signal: even drawing a straight line by hand,
 * consecutive samples wobble by a fraction of a pixel, and a pen on glass adds
 * tremor. Feeding those raw samples into the outline builder turns every
 * wobble into a bump in the stroke's edge.
 *
 * This is a centred moving average over a small window, applied to position
 * and pressure together. Centred (rather than the trailing average an
 * exponential filter gives) because we smooth the WHOLE stroke after the fact,
 * so there is no latency to trade against — a trailing filter would drag the
 * line behind the pen and round off corners asymmetrically.
 *
 * The endpoints are pinned: a stroke must start and end exactly where the pen
 * did, or dotting an `i` lands in the wrong place.
 *
 * `strength` 0 disables it; 1 is the default window. Returns a new array and
 * never mutates its input.
 */
export function smoothInk(points: readonly InkPoint[], strength = 1): InkPoint[] {
  const n = points.length;
  if (n < 3 || strength <= 0) return points.slice();

  // Window grows with strength but stays small: a wide window on a short
  // stroke would flatten genuine detail like the crossbar of a 't'.
  const half = Math.max(1, Math.min(4, Math.round(strength * 2)));
  const out: InkPoint[] = new Array(n) as InkPoint[];

  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1) {
      out[i] = { ...(points[i] as InkPoint) };
      continue;
    }
    // Shrink the window near the ends so it stays centred; an off-centre
    // window would pull the stroke sideways as it approaches the endpoint.
    const r = Math.min(half, i, n - 1 - i);
    let sx = 0;
    let sy = 0;
    let sp = 0;
    let count = 0;
    for (let k = -r; k <= r; k++) {
      const q = points[i + k] as InkPoint;
      sx += q.x;
      sy += q.y;
      sp += q.p;
      count += 1;
    }
    out[i] = { x: sx / count, y: sy / count, p: sp / count };
  }
  return out;
}

export function simplify(points: readonly InkPoint[], tolerance: number): InkPoint[] {
  const n = points.length;
  if (n < 3) return points.slice();

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop() as [number, number];
    const a = points[start] as InkPoint;
    const b = points[end] as InkPoint;
    let maxDist = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = distToSegment(points[i] as InkPoint, a, b);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }
    if (maxDist > tolerance && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const result: InkPoint[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) result.push(points[i] as InkPoint);
  }
  return result;
}

/**
 * Centripetal Catmull-Rom (alpha = 0.5) through `pts`, converted to cubic
 * Bezier segments. Output layout: [p0, c1_0, c2_0, p1, c1_1, c2_1, p2, ...] —
 * i.e. point, then the two control points leading to the *next* point,
 * repeated per segment. A consumer walks it as:
 *   moveTo(result[0]); for each segment i: cubicTo(result[3i+1], result[3i+2], result[3i+3])
 */
export function smoothPath(pts: readonly Vec[]): Vec[] {
  const n = pts.length;
  if (n < 2) return pts.slice();
  if (n === 2) {
    const p0 = pts[0] as Vec;
    const p1 = pts[1] as Vec;
    return [p0, lerpVec(p0, p1, 1 / 3), lerpVec(p0, p1, 2 / 3), p1];
  }

  const out: Vec[] = [pts[0] as Vec];
  for (let i = 0; i < n - 1; i++) {
    const p0 = (i > 0 ? pts[i - 1] : pts[i]) as Vec;
    const p1 = pts[i] as Vec;
    const p2 = pts[i + 1] as Vec;
    const p3 = (i + 2 < n ? pts[i + 2] : pts[i + 1]) as Vec;

    const [c1, c2] = catmullRomToBezier(p0, p1, p2, p3);
    out.push(c1, c2, p2);
  }
  return out;
}

function lerpVec(a: Vec, b: Vec, t: number): Vec {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
}

function catmullRomToBezier(p0: Vec, p1: Vec, p2: Vec, p3: Vec): [Vec, Vec] {
  const d1 = Math.max(dist(p0, p1), 1e-9);
  const d2 = Math.max(dist(p1, p2), 1e-9);
  const d3 = Math.max(dist(p2, p3), 1e-9);

  const d1a = Math.sqrt(d1);
  const d2a = Math.sqrt(d2);
  const d3a = Math.sqrt(d3);

  const d1a2 = d1a * d1a;
  const d2a2 = d2a * d2a;
  const d3a2 = d3a * d3a;

  const b1Denom = 3 * d1a * (d1a + d2a);
  const b2Denom = 3 * d3a * (d3a + d2a);

  let c1: Vec;
  if (b1Denom < 1e-9) {
    c1 = lerpVec(p1, p2, 1 / 3);
  } else {
    const k2 = 2 * d1a2 + 3 * d1a * d2a + d2a2;
    c1 = {
      x: (d1a2 * p2.x - d2a2 * p0.x + k2 * p1.x) / b1Denom,
      y: (d1a2 * p2.y - d2a2 * p0.y + k2 * p1.y) / b1Denom,
    };
  }

  let c2: Vec;
  if (b2Denom < 1e-9) {
    c2 = lerpVec(p1, p2, 2 / 3);
  } else {
    const k3 = 2 * d3a2 + 3 * d3a * d2a + d2a2;
    c2 = {
      x: (d3a2 * p1.x - d2a2 * p3.x + k3 * p2.x) / b2Denom,
      y: (d3a2 * p1.y - d2a2 * p3.y + k3 * p2.y) / b2Denom,
    };
  }

  return [c1, c2];
}

/** 0 pressure still draws at 30% of the base width, so very light touches stay visible. */
const MIN_PRESSURE_SCALE = 0.3;

function pressureScale(p: number): number {
  const c = clamp(p, 0, 1);
  return MIN_PRESSURE_SCALE + (1 - MIN_PRESSURE_SCALE) * c;
}

function easeTaper(t: number): number {
  return Math.sqrt(clamp(t, 0, 1));
}

/**
 * Outline polygon for a variable-width stroke. `width` is the base width;
 * each point's pressure scales it. This is what makes pen input feel right.
 *
 * Shape: walk the centreline once computing a smoothed normal per point
 * (averaging the incoming/outgoing segment directions so joins don't kink),
 * offset by +-radius to get a left and a right rail, then stitch
 * left + reverse(right) into one closed polygon. With `taper` on, radius
 * ramps from (near) zero up to full width over a short run at each end,
 * eased with sqrt so it doesn't look linear/mechanical.
 */
export function strokeOutline(points: readonly InkPoint[], width: number, taper: boolean): Vec[] {
  const n = points.length;
  if (n === 0) return [];

  if (n === 1) {
    const c = points[0] as InkPoint;
    const r = Math.max((width / 2) * pressureScale(c.p), width * 0.05, 1e-6);
    return [
      { x: c.x - r, y: c.y - r },
      { x: c.x + r, y: c.y - r },
      { x: c.x + r, y: c.y + r },
      { x: c.x - r, y: c.y + r },
    ];
  }

  const lengths: number[] = [0];
  for (let i = 1; i < n; i++) {
    lengths.push((lengths[i - 1] as number) + dist(points[i - 1] as InkPoint, points[i] as InkPoint));
  }
  const total = lengths[n - 1] as number;
  const taperLen = taper && total > 0 ? Math.min(total / 2, Math.max(width * 3, 1e-6)) : 0;

  function radiusAt(i: number): number {
    const base = (width / 2) * pressureScale((points[i] as InkPoint).p);
    if (taperLen <= 0) return base;
    const d = lengths[i] as number;
    const distFromEnd = total - d;
    let t = 1;
    if (d < taperLen) t = Math.min(t, easeTaper(d / taperLen));
    if (distFromEnd < taperLen) t = Math.min(t, easeTaper(distFromEnd / taperLen));
    return base * t;
  }

  const normals: Vec[] = [];
  for (let i = 0; i < n; i++) {
    const prev = points[Math.max(0, i - 1)] as InkPoint;
    const next = points[Math.min(n - 1, i + 1)] as InkPoint;
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy) || 1;
    normals.push({ x: -dy / len, y: dx / len });
  }

  const left: Vec[] = [];
  const right: Vec[] = [];
  for (let i = 0; i < n; i++) {
    const r = Math.max(radiusAt(i), 0);
    const p = points[i] as InkPoint;
    const nrm = normals[i] as Vec;
    left.push({ x: p.x + nrm.x * r, y: p.y + nrm.y * r });
    right.push({ x: p.x - nrm.x * r, y: p.y - nrm.y * r });
  }
  right.reverse();
  return left.concat(right);
}

// -- misc -------------------------------------------------------------------

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Snap `radians` to the nearest multiple of `stepRadians` within `tol`. */
export function snapAngle(radians: number, stepRadians: number, tol: number): number {
  if (stepRadians === 0) return radians;
  const nearest = Math.round(radians / stepRadians) * stepRadians;
  return Math.abs(radians - nearest) <= tol ? nearest : radians;
}
