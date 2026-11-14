/**
 * Freehand ink. The variable-width outline from geometry.strokeOutline is built
 * once per (shape id, points identity, width) into a CachedPath, so the backend
 * compiles a Path2D once and per-frame cost is a single fill.
 */

import { distToPolyline, pointInPolygon, rotatePoint, strokeOutline } from '@/core/geometry';
import type { DrawShape, InkPoint, Rect, Vec } from '@/core/types';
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
  return s.highlighter ? w * HIGHLIGHTER_SCALE : w;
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

function entryFor(s: DrawShape): InkEntry {
  const width = inkWidth(s);
  const hit = inkCache.get(s.id);
  if (hit && hit.points === s.points && hit.n === s.points.length && hit.width === width) return hit;
  const outline = strokeOutline(s.points, width, !s.highlighter);
  const path: CachedPath = hit
    ? hit.path
    : { id: `ink:${s.id}`, version: 0, build: () => undefined };
  path.build = (p: PathSink) => {
    p.beginPath();
    for (let i = 0; i < outline.length; i++) {
      const q = outline[i] as Vec;
      if (i === 0) p.moveTo(q.x, q.y);
      else p.lineTo(q.x, q.y);
    }
    p.closePath();
  };
  path.version++;
  if (!hit && inkCache.size >= INK_CACHE_LIMIT) inkCache.clear();
  const entry: InkEntry = { points: s.points, n: s.points.length, width, outline, path, sig: '' };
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
    p.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const q = pts[i] as InkPoint;
      if (i === 0) p.moveTo(q.x, q.y);
      else p.lineTo(q.x, q.y);
    }
    p.closePath();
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
    const outline = strokeOutline(s.points, inkWidth(s), !s.highlighter);
    const c = esc(resolve(s.style.stroke));
    const op = s.highlighter ? s.opacity * HIGHLIGHTER_ALPHA : s.opacity;
    let out = '';
    if (s.closed && s.style.fillStyle !== 'none' && s.points.length > 2) {
      out += `<path d="${polyD(s.points, true)}" ${svgFillAttrs(s.style, resolve)} stroke="none"/>`;
    }
    out += `<path d="${polyD(outline, true)}" fill="${c}"${s.highlighter ? ' style="mix-blend-mode:multiply"' : ''}/>`;
    return `<g opacity="${num(op)}">${out}</g>`;
  },
};
