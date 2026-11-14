/** line / polyline / bezier / polygon. Points are local to (x, y). */

import { distToPolyline, pointInPolygon, smoothPath } from '@/core/geometry';
import type { LineShape, Vec } from '@/core/types';
import type { Painter } from '@/render/backends/types';
import type { DrawContext, ShapeUtil } from '@/render/shapes';
import { worldBoundsOfLocal } from '@/render/shapes/draw';
import {
  basicAnchors,
  dashOf,
  defaultStyle,
  num,
  polyD,
  strokeWidthOf,
  svgFillAttrs,
  svgStrokeAttrs,
} from '@/render/shapes/geo';
import { hachureFor, hashString, jitterAmount, jitterPoints } from '@/render/shapes/hachure';

interface LineEntry {
  points: Vec[];
  n: number;
  kind: string;
  sk: number;
  /** Points actually drawn (jittered when sketchy). */
  pts: Vec[];
  /** Bezier control layout from smoothPath (bezier only). */
  curve: Vec[] | null;
  /** Polyline approximation of the drawn path, for hit testing. */
  flat: Vec[];
  /** Bounding box of pts / curve controls (superset of the drawn path). */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const cache = new Map<string, LineEntry>();
const LIMIT = 8000;

function flatten(curve: Vec[]): Vec[] {
  const out: Vec[] = [curve[0] as Vec];
  for (let i = 0; i + 3 < curve.length; i += 3) {
    const p0 = curve[i] as Vec;
    const c1 = curve[i + 1] as Vec;
    const c2 = curve[i + 2] as Vec;
    const p1 = curve[i + 3] as Vec;
    for (let s = 1; s <= 10; s++) {
      const t = s / 10;
      const u = 1 - t;
      out.push({
        x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p1.x,
        y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p1.y,
      });
    }
  }
  return out;
}

function entryFor(s: LineShape): LineEntry {
  const sk = s.style.sketchiness;
  const hit = cache.get(s.id);
  if (hit && hit.points === s.points && hit.n === s.points.length && hit.kind === s.kind && hit.sk === sk) return hit;
  const closed = s.kind === 'polygon';
  const amp = jitterAmount(sk, Math.max(s.w, s.h));
  const pts = sk === 0 || s.points.length < 2 ? s.points : jitterPoints(s.points, closed, hashString(s.id), amp);
  const curve = s.kind === 'bezier' && pts.length >= 2 ? smoothPath(pts) : null;
  const flat = curve ? flatten(curve) : pts;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const q of curve ?? pts) {
    if (q.x < minX) minX = q.x;
    if (q.y < minY) minY = q.y;
    if (q.x > maxX) maxX = q.x;
    if (q.y > maxY) maxY = q.y;
  }
  if (!hit && cache.size >= LIMIT) cache.clear();
  const entry: LineEntry = { points: s.points, n: s.points.length, kind: s.kind, sk, pts, curve, flat, minX, minY, maxX, maxY };
  cache.set(s.id, entry);
  return entry;
}

function trace(p: Painter, e: LineEntry, closed: boolean): void {
  p.beginPath();
  if (e.curve) {
    const c = e.curve;
    p.moveTo((c[0] as Vec).x, (c[0] as Vec).y);
    for (let i = 0; i + 3 < c.length; i += 3) {
      const a = c[i + 1] as Vec;
      const b = c[i + 2] as Vec;
      const d = c[i + 3] as Vec;
      p.cubicTo(a.x, a.y, b.x, b.y, d.x, d.y);
    }
    return;
  }
  for (let i = 0; i < e.pts.length; i++) {
    const q = e.pts[i] as Vec;
    if (i === 0) p.moveTo(q.x, q.y);
    else p.lineTo(q.x, q.y);
  }
  if (closed) p.closePath();
}

function drawLine(s: LineShape, p: Painter, ctx: DrawContext): void {
  if (s.points.length < 2) return;
  const e = entryFor(s);
  const st = s.style;
  const sw = strokeWidthOf(st.strokeWidth);
  const closed = s.kind === 'polygon';
  p.save();
  p.setAlpha(s.opacity);
  if (closed && st.fillStyle !== 'none') {
    const fc = ctx.resolve(st.fill);
    if (st.fillStyle === 'hachure') {
      const gap = Math.max(6, sw * 3.2);
      const hp = hachureFor(s.id, `${e.n}|${e.sk}|${s.w}|${s.h}|${gap}`, () => e.pts, gap, st.sketchiness, Math.min(s.w, s.h));
      p.save();
      trace(p, e, true);
      p.clip();
      p.strokeCached(hp, fc, { width: Math.max(1, sw * 0.5), cap: 'round' });
      p.restore();
    } else {
      trace(p, e, true);
      if (st.fillStyle === 'semi') p.setAlpha(s.opacity * 0.3);
      p.fill(fc);
      p.setAlpha(s.opacity);
    }
  }
  trace(p, e, closed);
  p.stroke(ctx.resolve(st.stroke), { width: sw, cap: 'round', join: 'round', dash: dashOf(st.dash, sw) });
  p.restore();
}

export const lineUtil: ShapeUtil<LineShape> = {
  type: 'line',
  filled: false,
  canEditText: false,

  defaults() {
    return {
      type: 'line',
      x: 0,
      y: 0,
      w: 100,
      h: 1,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      kind: 'line',
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
      style: defaultStyle(),
    };
  },

  bounds(s) {
    const pad = strokeWidthOf(s.style.strokeWidth) * 0.75 + jitterAmount(s.style.sketchiness, Math.max(s.w, s.h)) + 1;
    if (s.points.length === 0) {
      return worldBoundsOfLocal(s, { x: -pad, y: -pad, w: s.w + pad * 2, h: s.h + pad * 2 });
    }
    const e = entryFor(s);
    const minX = Math.min(e.minX, 0);
    const minY = Math.min(e.minY, 0);
    const maxX = Math.max(e.maxX, s.w);
    const maxY = Math.max(e.maxY, s.h);
    return worldBoundsOfLocal(s, { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 });
  },

  draw: drawLine,

  hitTest(s, local, tol) {
    if (s.points.length < 2) return false;
    const e = entryFor(s);
    const t = tol + strokeWidthOf(s.style.strokeWidth) / 2;
    const closed = s.kind === 'polygon';
    if (closed && s.style.fillStyle !== 'none' && pointInPolygon(local, s.points)) return true;
    return distToPolyline(local, e.flat, closed) <= t;
  },

  resize(s, next, opts) {
    const init = (opts.initial.type === 'line' ? opts.initial : s) as LineShape;
    const sx = init.w > 0 ? next.w / init.w : 1;
    const sy = init.h > 0 ? next.h / init.h : 1;
    return {
      x: next.x,
      y: next.y,
      w: Math.max(1, next.w),
      h: Math.max(1, next.h),
      points: init.points.map((q) => ({ x: q.x * sx, y: q.y * sy })),
    };
  },

  anchors() {
    return basicAnchors();
  },

  toSvg(s, resolve) {
    if (s.points.length < 2) return '';
    const closed = s.kind === 'polygon';
    let d: string;
    if (s.kind === 'bezier') {
      const c = smoothPath(s.points);
      d = `M${num((c[0] as Vec).x)} ${num((c[0] as Vec).y)}`;
      for (let i = 0; i + 3 < c.length; i += 3) {
        const a = c[i + 1] as Vec;
        const b = c[i + 2] as Vec;
        const e = c[i + 3] as Vec;
        d += `C${num(a.x)} ${num(a.y)} ${num(b.x)} ${num(b.y)} ${num(e.x)} ${num(e.y)}`;
      }
    } else {
      d = polyD(s.points, closed);
    }
    const fill = closed ? svgFillAttrs(s.style, resolve) : 'fill="none"';
    return `<path d="${d}" ${fill} ${svgStrokeAttrs(s.style, resolve)} opacity="${s.opacity}"/>`;
  },
};
