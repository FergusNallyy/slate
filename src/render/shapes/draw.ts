/**
 * Freehand ink. The variable-width outline from core/ink.ts is built once per
 * (shape id, points identity, width) into a CachedPath, so the backend
 * compiles a Path2D once and per-frame cost is a single fill.
 */

import { distToPolyline, pointInPolygon, rotatePoint } from '@/core/geometry';
import { inkOutline } from '@/core/ink';
import type { DrawShape, InkParams, InkPoint, Rect, Vec } from '@/core/types';
import type { CachedPath, PathSink } from '@/render/backends/types';
import type { ShapeUtil } from '@/render/shapes';
import { hachureFor } from '@/render/shapes/hachure';
import { basicAnchors, defaultStyle, num, polyD, strokeWidthOf, svgFillAttrs } from '@/render/shapes/geo';
import { esc } from '@/render/shapes/geo';

export const HIGHLIGHTER_SCALE = 4;
export const HIGHLIGHTER_ALPHA = 0.4;

/** Effective ink width in local units. */
export function inkWidth(s: DrawShape): number {
  const w = strokeWidthOf(s.style.strokeWidth);
  // widthScale captures the zoom the stroke was drawn at, so the pen felt the
  // same thickness on screen whatever the zoom. See DrawShape.widthScale.
  const scale = typeof s.widthScale === 'number' && s.widthScale > 0 ? s.widthScale : 1;
  return (s.highlighter ? w * HIGHLIGHTER_SCALE : w) * scale;
}

/** The stroke's pressure response; older strokes predate the field. */
export function inkParamsOf(s: DrawShape): InkParams {
  if (s.ink) return s.ink;
  return { thinning: s.highlighter ? 0 : 0.7, taper: !s.highlighter };
}

/** The filled outline of a stroke, in local units. */
export function outlineOf(s: DrawShape): Vec[] {
  const ink = inkParamsOf(s);
  return inkOutline(s.points, { size: inkWidth(s), thinning: ink.thinning, taper: ink.taper });
}

/**
 * World AABB of a LOCAL rect, rotated about the shape's centre (which is the
 * centre of its (x,y,w,h) box, not of the local rect).
 */
export function worldBoundsOfLocal(
  shape: { x: number; y: number; w: number; h: number; rotation: number },
  r: Rect,
): Rect {
  const cx = shape.x + shape.w / 2;
  const cy = shape.y + shape.h / 2;
  const c = { x: cx, y: cy };
  const corners: Vec[] = [
    { x: shape.x + r.x, y: shape.y + r.y },
    { x: shape.x + r.x + r.w, y: shape.y + r.y },
    { x: shape.x + r.x, y: shape.y + r.y + r.h },
    { x: shape.x + r.x + r.w, y: shape.y + r.y + r.h },
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const q of corners) {
    const p = shape.rotation === 0 ? q : rotatePoint(q, c, shape.rotation);
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

interface InkEntry {
  points: InkPoint[];
  n: number;
  width: number;
  outline: Vec[];
  path: CachedPath;
  sig: string;
}

const inkCache = new Map<string, InkEntry>();
const INK_CACHE_LIMIT = 8000;

/**
 * Trace a closed loop as a smooth curve instead of a polygon.
 *
 * The stroke outline is a dense ring of points, and joining them with lineTo
 * makes every one of them a visible corner — which is what made handwriting
 * look faceted however many samples the pen gave us. Using each point as a
 * quadratic CONTROL point and the midpoints as the on-curve points yields a
 * curve that is C1-continuous everywhere by construction, with no corners and
 * no risk of the overshoot a Catmull-Rom fit can produce on a tight hook.
 *
 * It costs nothing extra: same number of path commands, and the path is still
 * compiled once and cached.
 */
function traceSmoothLoop(p: PathSink, pts: readonly Vec[]): void {
  const n = pts.length;
  p.beginPath();
  if (n === 0) return;
  if (n < 3) {
    const a = pts[0] as Vec;
    p.moveTo(a.x, a.y);
    for (let i = 1; i < n; i++) {
      const q = pts[i] as Vec;
      p.lineTo(q.x, q.y);
    }
    p.closePath();
    return;
  }

  const mid = (a: Vec, b: Vec): Vec => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  let from = mid(pts[n - 1] as Vec, pts[0] as Vec);
  p.moveTo(from.x, from.y);
  for (let i = 0; i < n; i++) {
    const ctrl = pts[i] as Vec;
    const to = mid(ctrl, pts[(i + 1) % n] as Vec);
    p.quadTo(ctrl.x, ctrl.y, to.x, to.y);
    from = to;
  }
  p.closePath();
}

/** SVG twin of traceSmoothLoop, so exported ink matches what is on screen. */
export function smoothLoopD(pts: readonly Vec[]): string {
  const n = pts.length;
  if (n < 3) return polyD(pts, true);
  const mx = (i: number): string => num(((pts[i % n] as Vec).x + (pts[(i + 1) % n] as Vec).x) / 2);
  const my = (i: number): string => num(((pts[i % n] as Vec).y + (pts[(i + 1) % n] as Vec).y) / 2);
  let d = `M${mx(n - 1)} ${my(n - 1)}`;
  for (let i = 0; i < n; i++) {
    const c = pts[i] as Vec;
    d += `Q${num(c.x)} ${num(c.y)} ${mx(i)} ${my(i)}`;
  }
  return d + 'Z';
}

function entryFor(s: DrawShape): InkEntry {
  const width = inkWidth(s);
  const ink = inkParamsOf(s);
  const sig = `${ink.thinning}|${ink.taper ? 1 : 0}`;
  const hit = inkCache.get(s.id);
  if (hit && hit.points === s.points && hit.n === s.points.length && hit.width === width && hit.sig === sig) return hit;
  const outline = outlineOf(s);
  const path: CachedPath = hit
    ? hit.path
    : { id: `ink:${s.id}`, version: 0, build: () => undefined };
  path.build = (p: PathSink) => {
    traceSmoothLoop(p, outline);
  };
  path.version++;
  if (!hit && inkCache.size >= INK_CACHE_LIMIT) inkCache.clear();
  const entry: InkEntry = { points: s.points, n: s.points.length, width, outline, path, sig };
  inkCache.set(s.id, entry);
  return entry;
}

const closedCache = new Map<string, { points: InkPoint[]; n: number; path: CachedPath }>();

function closedPathFor(s: DrawShape): CachedPath {
  const hit = closedCache.get(s.id);
  if (hit && hit.points === s.points && hit.n === s.points.length) return hit.path;
  const pts = s.points;
  const path: CachedPath = hit ? hit.path : { id: `inkfill:${s.id}`, version: 0, build: () => undefined };
  path.build = (p: PathSink) => {
    traceSmoothLoop(p, pts);
  };
  path.version++;
  if (!hit && closedCache.size >= INK_CACHE_LIMIT) closedCache.clear();
  closedCache.set(s.id, { points: pts, n: pts.length, path });
  return path;
}

export const drawUtil: ShapeUtil<DrawShape> = {
  type: 'draw',
  filled: false,
  canEditText: false,

  defaults() {
    const style = defaultStyle();
    return {
      type: 'draw',
      x: 0,
      y: 0,
      w: 1,
      h: 1,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      points: [],
      style,
      highlighter: false,
      closed: false,
    };
  },

  bounds(s) {
    const pad = inkWidth(s) + 1;
    if (s.points.length === 0) {
      return worldBoundsOfLocal(s, { x: -pad, y: -pad, w: s.w + pad * 2, h: s.h + pad * 2 });
    }
    let minX = 0;
    let minY = 0;
    let maxX = s.w;
    let maxY = s.h;
    for (const q of s.points) {
      if (q.x < minX) minX = q.x;
      if (q.y < minY) minY = q.y;
      if (q.x > maxX) maxX = q.x;
      if (q.y > maxY) maxY = q.y;
    }
    return worldBoundsOfLocal(s, { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 });
  },

  draw(s, p, ctx) {
    if (s.points.length === 0) return;
    const st = s.style;
    const color = ctx.resolve(st.stroke);
    p.save();
    if (s.highlighter) {
      p.setBlend('multiply');
      p.setAlpha(s.opacity * HIGHLIGHTER_ALPHA);
    } else {
      p.setAlpha(s.opacity);
    }
    if (s.closed && st.fillStyle !== 'none' && s.points.length > 2) {
      const fc = ctx.resolve(st.fill);
      if (st.fillStyle === 'hachure') {
        const sw = strokeWidthOf(st.strokeWidth);
        const gap = Math.max(6, sw * 3.2);
        const hp = hachureFor(s.id, `${s.points.length}|${s.w}|${s.h}|${gap}`, () => s.points, gap, st.sketchiness, Math.min(s.w, s.h));
        p.strokeCached(hp, fc, { width: Math.max(1, sw * 0.5), cap: 'round' });
      } else {
        if (st.fillStyle === 'semi') p.setAlpha(s.opacity * 0.3);
        p.fillCached(closedPathFor(s), fc);
        p.setAlpha(s.opacity);
      }
    }
    const e = entryFor(s);
    p.fillCached(e.path, color, 'nonzero');
    if (s.highlighter) p.setBlend('normal');
    p.restore();
  },

  hitTest(s, local, tol) {
    const pts = s.points;
    if (pts.length === 0) return false;
    const t = tol + inkWidth(s) / 2;
    if (s.closed && s.style.fillStyle !== 'none' && pts.length > 2 && pointInPolygon(local, pts)) return true;
    if (pts.length === 1) {
      const q = pts[0] as InkPoint;
      return Math.hypot(local.x - q.x, local.y - q.y) <= t;
    }
    return distToPolyline(local, pts, s.closed) <= t;
  },

  resize(s, next, opts) {
    const init = (opts.initial.type === 'draw' ? opts.initial : s) as DrawShape;
    const sx = init.w > 0 ? next.w / init.w : 1;
    const sy = init.h > 0 ? next.h / init.h : 1;
    return {
      x: next.x,
      y: next.y,
      w: Math.max(1, next.w),
      h: Math.max(1, next.h),
      points: init.points.map((q) => ({ x: q.x * sx, y: q.y * sy, p: q.p })),
    };
  },

  anchors() {
    return basicAnchors();
  },

  toSvg(s, resolve) {
    if (s.points.length === 0) return '';
    const outline = outlineOf(s);
    const c = esc(resolve(s.style.stroke));
    const op = s.highlighter ? s.opacity * HIGHLIGHTER_ALPHA : s.opacity;
    let out = '';
    if (s.closed && s.style.fillStyle !== 'none' && s.points.length > 2) {
      out += `<path d="${polyD(s.points, true)}" ${svgFillAttrs(s.style, resolve)} stroke="none"/>`;
    }
    out += `<path d="${smoothLoopD(outline)}" fill="${c}"${s.highlighter ? ' style="mix-blend-mode:multiply"' : ''}/>`;
    return `<g opacity="${num(op)}">${out}</g>`;
  },
};
