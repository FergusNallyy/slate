/**
 * Ink outlines: the filled shape of a freehand stroke.
 *
 * Why this exists
 * ---------------
 * The first outline (geometry.strokeOutline) offset every centreline point by
 * its radius and joined the two rails. That is the textbook construction, and
 * it is exactly what makes cheap whiteboards look scratchy:
 *
 *  - every bit of digitiser jitter is copied straight onto both rails, so the
 *    edges wobble at the pixel level;
 *  - at a sharp turn the rails cross and leave a spike or notch;
 *  - the ends are cut off flat, or taper to a needle.
 *
 * Good whiteboard ink fixes all three, and this module does the same:
 *
 *  1. Rail smoothing. A rail point is only emitted once it has moved a
 *     meaningful fraction of the pen width from the previous one, so sub-width
 *     jitter never reaches the edge. (The centreline itself is stabilised at
 *     input time by the pen tool, which is why that is not done here: doing it
 *     at render time would make the stroke shift when it is committed.)
 *  2. Rounded turns. Where the stroke doubles back (more than 90 degrees),
 *     both rails sweep a half circle round the point instead of crossing.
 *  3. Round caps, and eased tapers that end in a small round tip rather than
 *     a needle.
 *
 * Width model: radius = size/2 * (1 - thinning * (1 - pressure)). Thinning 0
 * is a uniform line; thinning 1 lets pressure take it all the way to nothing.
 * Full pressure is always the nominal width, so a mouse line and a firmly
 * pressed pen line are the same weight.
 *
 * The output is a closed ring of points meant to be traced with quadratic
 * curves through the midpoints (render/shapes/draw.ts#traceSmoothLoop).
 * Pure; never mutates its input.
 */

import type { InkPoint, Vec } from '@/core/types';

export interface InkOutlineOptions {
  /** Nominal stroke diameter, in the same units as the points. */
  size: number;
  /** 0..1. How much pressure narrows the line. */
  thinning: number;
  /** Taper the start and end. */
  taper: boolean;
}

/** Thinnest a taper gets, as a fraction of the radius, so tips stay round. */
const TAPER_TIP = 0.14;
/** Taper run as a multiple of the nominal width. */
const TAPER_WIDTHS = 3.5;
/** A rail point must move this fraction of the width to be emitted. */
const RAIL_SMOOTHING = 0.22;
/** Points on a round cap or turn. Enough to look round at any zoom. */
const ARC_STEPS = 12;

export function inkRadius(size: number, thinning: number, pressure: number): number {
  const p = pressure < 0 ? 0 : pressure > 1 ? 1 : pressure;
  const t = thinning < 0 ? 0 : thinning > 1 ? 1 : thinning;
  return (size / 2) * (1 - t * (1 - p));
}

const easeOutQuad = (t: number): number => t * (2 - t);
const easeOutCubic = (t: number): number => {
  const u = t - 1;
  return u * u * u + 1;
};

function rotate(v: Vec, a: number): Vec {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
}

/** A circle, used for dots and for strokes too short to have a direction. */
function circle(c: Vec, r: number): Vec[] {
  const out: Vec[] = [];
  const steps = ARC_STEPS * 2;
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    out.push({ x: c.x + Math.cos(a) * r, y: c.y + Math.sin(a) * r });
  }
  return out;
}

/**
 * Half-circle sweep of `from` (an offset from `c`) through -PI, appended to
 * `out`. Skips the first point, which the caller has already emitted.
 */
function sweep(out: Vec[], c: Vec, from: Vec, turn: number): void {
  for (let k = 1; k <= ARC_STEPS; k++) {
    const v = rotate(from, (turn * k) / ARC_STEPS);
    out.push({ x: c.x + v.x, y: c.y + v.y });
  }
}

export function inkOutline(points: readonly InkPoint[], opts: InkOutlineOptions): Vec[] {
  const size = Math.max(opts.size, 1e-9);

  // Drop exact duplicates: they have no direction and would divide by zero.
  const pts: InkPoint[] = [];
  const eps = size * 1e-4;
  for (const q of points) {
    const last = pts[pts.length - 1];
    if (!last || Math.hypot(q.x - last.x, q.y - last.y) > eps) pts.push(q);
  }
  const n = pts.length;
  if (n === 0) return [];

  // Running length, for the tapers.
  const run: number[] = new Array(n) as number[];
  run[0] = 0;
  for (let i = 1; i < n; i++) {
    const a = pts[i - 1] as InkPoint;
    const b = pts[i] as InkPoint;
    run[i] = (run[i - 1] as number) + Math.hypot(b.x - a.x, b.y - a.y);
  }
  const total = run[n - 1] as number;

  const first = pts[0] as InkPoint;
  if (n === 1 || total < size * 0.25) {
    // A dot. Use the firmest pressure seen so a tap is never a speck.
    let p = 0;
    for (const q of pts) p = Math.max(p, q.p);
    return circle(first, Math.max(inkRadius(size, opts.thinning, p), size * 0.2));
  }

  const taperLen = opts.taper ? Math.min(total * 0.45, size * TAPER_WIDTHS) : 0;
  const radius = (i: number): number => {
    let r = inkRadius(size, opts.thinning, (pts[i] as InkPoint).p);
    if (taperLen > 0) {
      const d = run[i] as number;
      const e = total - d;
      let t = 1;
      if (d < taperLen) t = Math.min(t, easeOutQuad(d / taperLen));
      if (e < taperLen) t = Math.min(t, easeOutCubic(e / taperLen));
      r *= TAPER_TIP + (1 - TAPER_TIP) * t;
    }
    // Never let pressure collapse the line to an invisible hair.
    return Math.max(r, size * 0.04);
  };

  // Unit direction of each segment i -> i+1.
  const seg: Vec[] = new Array(n - 1) as Vec[];
  for (let i = 0; i < n - 1; i++) {
    const a = pts[i] as InkPoint;
    const b = pts[i + 1] as InkPoint;
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    seg[i] = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
  }

  const left: Vec[] = [];
  const right: Vec[] = [];
  const minRail = size * RAIL_SMOOTHING;
  const minRail2 = minRail * minRail;
  const far = (a: Vec | undefined, b: Vec): boolean =>
    !a || (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y) > minRail2;

  for (let i = 0; i < n; i++) {
    const c = pts[i] as InkPoint;
    const r = radius(i);
    const dIn = (i > 0 ? seg[i - 1] : seg[0]) as Vec;
    const dOut = (i < n - 1 ? seg[i] : seg[n - 2]) as Vec;
    const isEnd = i === 0 || i === n - 1;

    if (!isEnd && dIn.x * dOut.x + dIn.y * dOut.y < 0) {
      // Doubling back. Offsetting along one averaged normal would make the
      // rails cross into a spike, so round the turn instead: each rail
      // sweeps a half circle about the point, out through the direction of
      // travel, and carries on from the far side.
      const nIn = { x: -dIn.y * r, y: dIn.x * r };
      left.push({ x: c.x + nIn.x, y: c.y + nIn.y });
      sweep(left, c, nIn, -Math.PI);
      const nInR = { x: -nIn.x, y: -nIn.y };
      right.push({ x: c.x + nInR.x, y: c.y + nInR.y });
      sweep(right, c, nInR, Math.PI);
      continue;
    }

    // Normal of the averaged direction, so joins bend instead of kinking.
    let dx = dIn.x + dOut.x;
    let dy = dIn.y + dOut.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) {
      dx = dIn.x;
      dy = dIn.y;
    } else {
      dx /= len;
      dy /= len;
    }
    const l = { x: c.x - dy * r, y: c.y + dx * r };
    const rt = { x: c.x + dy * r, y: c.y - dx * r };
    // The ends are always emitted: the caps hang off them.
    if (isEnd || far(left[left.length - 1], l)) left.push(l);
    if (isEnd || far(right[right.length - 1], rt)) right.push(rt);
  }

  // Caps: a half circle round each end, swept the same way as the rails so
  // the ring keeps one winding. With a taper the radius there is tiny, so the
  // cap is just a rounded tip.
  const last = pts[n - 1] as InkPoint;
  const dEnd = seg[n - 2] as Vec;
  const rEnd = radius(n - 1);
  const endFrom = { x: -dEnd.y * rEnd, y: dEnd.x * rEnd };
  const endCap: Vec[] = [];
  sweep(endCap, last, endFrom, -Math.PI);
  endCap.pop(); // the last cap point coincides with the right rail's end

  const dStart = seg[0] as Vec;
  const rStart = radius(0);
  const startFrom = { x: dStart.y * rStart, y: -dStart.x * rStart };
  const startCap: Vec[] = [];
  sweep(startCap, first, startFrom, -Math.PI);
  startCap.pop(); // coincides with the left rail's start

  right.reverse();
  return left.concat(endCap, right, startCap);
}
