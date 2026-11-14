/**
 * Arrow: DRAWING ONLY. Routing and binding live in tools/arrow.ts, which writes
 * `route` (world coords). Here we convert the route into the shape's local
 * space once, cache it, and render line + heads + mid-route label.
 *
 * Arrows are the one shape whose geometry is stored in world space, so unlike
 * every other util this one reads shape.x/y to convert route -> local. That is
 * a float64 subtraction of two nearby numbers, so precision is preserved.
 * Rotation is un-applied here (the renderer re-applies it), so a rotated arrow
 * still lands exactly on its world route.
 */

import { distToPolyline, smoothPath } from '@/core/geometry';
import type { ArrowHead, ArrowShape, ArrowTerminal, Rect, Vec } from '@/core/types';
import type { Painter } from '@/render/backends/types';
import type { ShapeUtil } from '@/render/shapes';
import {
  activeDetail,
  basicAnchors,
  dashOf,
  defaultStyle,
  defaultText,
  esc,
  LABEL_MIN_PX,
  num,
  polyD,
  strokeWidthOf,
  svgStrokeAttrs,
  svgText,
  textRunOf,
} from '@/render/shapes/geo';
import { jitterAmount } from '@/render/shapes/hachure';

interface HeadPrim {
  kind: 'open' | 'fill' | 'circle' | 'bar';
  pts: Vec[];
  r: number;
}

interface ArrowEntry {
  // cache key
  route: Vec[] | undefined;
  start: ArrowTerminal;
  end: ArrowTerminal;
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  routing: string;
  sw: number;
  startHead: ArrowHead;
  endHead: ArrowHead;
  // derived
  local: Vec[];
  /** Polyline actually stroked (trimmed at filled heads). */
  stroke: Vec[];
  /** Smoothed cubic layout when routing is 'curved'. */
  curve: Vec[] | null;
  heads: HeadPrim[];
  mid: Vec;
}

const cache = new Map<string, ArrowEntry>();
const LIMIT = 8000;

export function headSize(sw: number): number {
  return Math.max(10, sw * 4);
}

function toLocalRoute(s: ArrowShape): Vec[] {
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;
  const cos = Math.cos(-s.rotation);
  const sin = Math.sin(-s.rotation);
  const conv = (q: Vec): Vec => {
    if (s.rotation === 0) return { x: q.x - s.x, y: q.y - s.y };
    const dx = q.x - cx;
    const dy = q.y - cy;
    return { x: cx + dx * cos - dy * sin - s.x, y: cy + dx * sin + dy * cos - s.y };
  };
  if (s.route && s.route.length >= 2) return s.route.map(conv);
  // Fallback: straight line between terminals. A bound terminal without a
  // route falls back to the box corner (tools/arrow.ts normally supplies one).
  const a: Vec = s.start.kind === 'point' ? conv({ x: s.start.x, y: s.start.y }) : { x: 0, y: 0 };
  const b: Vec = s.end.kind === 'point' ? conv({ x: s.end.x, y: s.end.y }) : { x: s.w, y: s.h };
  return [a, b];
}

function headPrim(kind: ArrowHead, tip: Vec, from: Vec, sw: number): HeadPrim | null {
  if (kind === 'none') return null;
  const L = headSize(sw);
  let dx = tip.x - from.x;
  let dy = tip.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  dx /= len;
  dy /= len;
  const nx = -dy;
  const ny = dx;
  const back = (d: number): Vec => ({ x: tip.x - dx * d, y: tip.y - dy * d });
  switch (kind) {
    case 'arrow': {
      const b = back(L);
      const w = L * 0.5;
      return {
        kind: 'open',
        pts: [{ x: b.x + nx * w, y: b.y + ny * w }, tip, { x: b.x - nx * w, y: b.y - ny * w }],
        r: 0,
      };
    }
    case 'triangle': {
      const b = back(L);
      const w = L * 0.45;
      return {
        kind: 'fill',
        pts: [tip, { x: b.x + nx * w, y: b.y + ny * w }, { x: b.x - nx * w, y: b.y - ny * w }],
        r: 0,
      };
    }
    case 'diamond': {
      const m = back(L * 0.5);
      const b = back(L);
      const w = L * 0.35;
      return {
        kind: 'fill',
        pts: [tip, { x: m.x + nx * w, y: m.y + ny * w }, b, { x: m.x - nx * w, y: m.y - ny * w }],
        r: 0,
      };
    }
    case 'dot': {
      const r = L * 0.3;
      return { kind: 'circle', pts: [back(r)], r };
    }
    case 'bar': {
      const w = L * 0.5;
      return {
        kind: 'bar',
        pts: [
          { x: tip.x + nx * w, y: tip.y + ny * w },
          { x: tip.x - nx * w, y: tip.y - ny * w },
        ],
        r: 0,
      };
    }
  }
}

/** How far to pull the stroked line back from a terminal so it does not poke through the head. */
function trimFor(kind: ArrowHead, sw: number): number {
  const L = headSize(sw);
  if (kind === 'triangle') return L * 0.8;
  if (kind === 'diamond') return L * 0.9;
  if (kind === 'dot') return L * 0.6;
  return 0;
}

function trimmed(pts: Vec[], atStart: number, atEnd: number): Vec[] {
  if (pts.length < 2 || (atStart <= 0 && atEnd <= 0)) return pts;
  const out = pts.slice();
  const pull = (i: number, j: number, d: number): void => {
    const a = out[i] as Vec;
    const b = out[j] as Vec;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len <= d + 0.001) return; // too short to trim
    const t = d / len;
    out[i] = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  };
  if (atStart > 0) pull(0, 1, atStart);
  if (atEnd > 0) pull(out.length - 1, out.length - 2, atEnd);
  return out;
}

function midpoint(pts: Vec[]): Vec {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot((pts[i] as Vec).x - (pts[i - 1] as Vec).x, (pts[i] as Vec).y - (pts[i - 1] as Vec).y);
  }
  let acc = total / 2;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1] as Vec;
    const b = pts[i] as Vec;
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (acc <= seg && seg > 0) {
      const t = acc / seg;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    acc -= seg;
  }
  return pts[0] ?? { x: 0, y: 0 };
}

function sameTerminal(a: ArrowTerminal, b: ArrowTerminal): boolean {
  if (a === b) return true;
  if (a.kind === 'point' && b.kind === 'point') return a.x === b.x && a.y === b.y;
  return (
    a.kind === 'bound' &&
    b.kind === 'bound' &&
    a.shape === b.shape &&
    a.anchor.x === b.anchor.x &&
    a.anchor.y === b.anchor.y
  );
}

function buildHeads(s: ArrowShape, local: Vec[], sw: number): HeadPrim[] {
  const n = local.length;
  const heads: HeadPrim[] = [];
  const hs = headPrim(s.startHead, local[0] as Vec, local[1] as Vec, sw);
  if (hs) heads.push(hs);
  const he = headPrim(s.endHead, local[n - 1] as Vec, local[n - 2] as Vec, sw);
  if (he) heads.push(he);
  return heads;
}

function entryFor(s: ArrowShape): ArrowEntry {
  const sw = strokeWidthOf(s.style.strokeWidth);
  const hit = cache.get(s.id);
  if (
    hit &&
    hit.route === s.route &&
    hit.x === s.x &&
    hit.y === s.y &&
    hit.w === s.w &&
    hit.h === s.h &&
    hit.rot === s.rotation &&
    hit.routing === s.routing &&
    hit.sw === sw &&
    hit.startHead === s.startHead &&
    hit.endHead === s.endHead &&
    sameTerminal(hit.start, s.start) &&
    sameTerminal(hit.end, s.end)
  ) {
    return hit;
  }
  const local = toLocalRoute(s);
  const base = trimmed(local, trimFor(s.startHead, sw), trimFor(s.endHead, sw));
  const curve = s.routing === 'curved' && base.length >= 3 ? smoothPath(base) : null;
  if (!hit && cache.size >= LIMIT) cache.clear();
  const entry: ArrowEntry = {
    route: s.route,
    start: s.start,
    end: s.end,
    x: s.x,
    y: s.y,
    w: s.w,
    h: s.h,
    rot: s.rotation,
    routing: s.routing,
    sw,
    startHead: s.startHead,
    endHead: s.endHead,
    local,
    stroke: base,
    curve,
    heads: buildHeads(s, local, sw),
    mid: midpoint(local),
  };
  cache.set(s.id, entry);
  return entry;
}

function drawHeads(p: Painter, heads: HeadPrim[], color: string, sw: number): void {
  const opts = { width: sw, cap: 'round' as const, join: 'round' as const, dash: null };
  for (const h of heads) {
    p.beginPath();
    if (h.kind === 'circle') {
      const c = h.pts[0] as Vec;
      p.ellipse(c.x, c.y, h.r, h.r);
      p.fill(color);
      continue;
    }
    for (let i = 0; i < h.pts.length; i++) {
      const q = h.pts[i] as Vec;
      if (i === 0) p.moveTo(q.x, q.y);
      else p.lineTo(q.x, q.y);
    }
    if (h.kind === 'fill') {
      p.closePath();
      p.fill(color);
      p.stroke(color, opts);
    } else {
      p.stroke(color, opts);
    }
  }
}

function curveD(c: Vec[]): string {
  let d = `M${num((c[0] as Vec).x)} ${num((c[0] as Vec).y)}`;
  for (let i = 0; i + 3 < c.length; i += 3) {
    const a = c[i + 1] as Vec;
    const b = c[i + 2] as Vec;
    const e = c[i + 3] as Vec;
    d += `C${num(a.x)} ${num(a.y)} ${num(b.x)} ${num(b.y)} ${num(e.x)} ${num(e.y)}`;
  }
  return d;
}

export const arrowUtil: ShapeUtil<ArrowShape> = {
  type: 'arrow',
  filled: false,
  canEditText: true,

  defaults() {
    return {
      type: 'arrow',
      x: 0,
      y: 0,
      w: 100,
      h: 0,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      start: { kind: 'point', x: 0, y: 0 },
      end: { kind: 'point', x: 100, y: 0 },
      routing: 'straight',
      startHead: 'none',
      endHead: 'arrow',
      style: defaultStyle(),
      label: defaultText({ fontSize: 16 }),
    };
  },

  bounds(s) {
    const sw = strokeWidthOf(s.style.strokeWidth);
    const pts: Vec[] =
      s.route && s.route.length >= 2
        ? s.route
        : [
            s.start.kind === 'point' ? { x: s.start.x, y: s.start.y } : { x: s.x, y: s.y },
            s.end.kind === 'point' ? { x: s.end.x, y: s.end.y } : { x: s.x + s.w, y: s.y + s.h },
          ];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const q of pts) {
      if (q.x < minX) minX = q.x;
      if (q.y < minY) minY = q.y;
      if (q.x > maxX) maxX = q.x;
      if (q.y > maxY) maxY = q.y;
    }
    // Curved routes are smoothed through the route points and can overshoot.
    const overshoot = s.routing === 'curved' ? Math.max(maxX - minX, maxY - minY) * 0.15 : 0;
    const pad = sw * 0.75 + headSize(sw) + jitterAmount(s.style.sketchiness, 100) + overshoot + 1;
    let r: Rect = { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
    if (s.label.text) {
      // The label is centred on the route midpoint; reserve a generous box.
      const mx = (minX + maxX) / 2;
      const my = (minY + maxY) / 2;
      const textW = s.label.text.length * s.label.fontSize * 0.62;
      const lw = Math.min(220, textW) + 24;
      const lines = s.label.text.split('\n').length + Math.ceil(textW / 220);
      const lh = lines * s.label.fontSize * 1.25 + 14;
      const x0 = Math.min(r.x, mx - lw / 2);
      const y0 = Math.min(r.y, my - lh / 2);
      const x1 = Math.max(r.x + r.w, mx + lw / 2);
      const y1 = Math.max(r.y + r.h, my + lh / 2);
      r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    return r;
  },

  draw(s, p, ctx) {
    const e = entryFor(s);
    if (e.local.length < 2) return;
    const st = s.style;
    const color = ctx.resolve(st.stroke);
    p.save();
    p.setAlpha(s.opacity);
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
    } else {
      for (let i = 0; i < e.stroke.length; i++) {
        const q = e.stroke[i] as Vec;
        if (i === 0) p.moveTo(q.x, q.y);
        else p.lineTo(q.x, q.y);
      }
    }
    p.stroke(color, { width: e.sw, cap: 'round', join: 'round', dash: dashOf(st.dash, e.sw) });
    drawHeads(p, e.heads, color, e.sw);

    // Label. Size is judged by the arrow's extent, since its own box can be ~0 high.
    const px = (Math.max(s.w, s.h) * ctx.view.scale) / ctx.view.dpr;
    const d = activeDetail(s.detail, px);
    const text = s.label.text;
    if ((text || d) && px >= LABEL_MIN_PX && (s.label.fontSize * ctx.view.scale) / ctx.view.dpr >= 3) {
      const paint = (t: string, alpha: number): void => {
        if (!t || alpha <= 0) return;
        const run = textRunOf({ ...s.label, align: 'center' }, 220, t);
        const m = p.measureText(run);
        const rx = e.mid.x - m.w / 2 - 5;
        const ry = e.mid.y - m.h / 2 - 3;
        p.setAlpha(s.opacity * alpha * 0.92);
        p.beginPath();
        p.roundRect(rx, ry, m.w + 10, m.h + 6, 4);
        p.fill(ctx.resolve('t:surface'));
        p.setAlpha(s.opacity * alpha);
        p.drawText(run, e.mid.x, ry + 3, ctx.resolve(s.label.color));
      };
      if (d) {
        paint(text, 1 - d.alpha);
        paint(d.tier.text, d.alpha);
      } else {
        paint(text, 1);
      }
    }
    p.restore();
  },

  hitTest(s, local, tol) {
    const e = entryFor(s);
    return distToPolyline(local, e.local, false) <= tol + e.sw / 2;
  },

  resize(s, next, opts) {
    const init = (opts.initial.type === 'arrow' ? opts.initial : s) as ArrowShape;
    const sx = init.w > 0 ? next.w / init.w : 1;
    const sy = init.h > 0 ? next.h / init.h : 1;
    const map = (q: Vec): Vec => ({ x: next.x + (q.x - init.x) * sx, y: next.y + (q.y - init.y) * sy });
    const term = (t: ArrowTerminal): ArrowTerminal => (t.kind === 'point' ? { kind: 'point', ...map(t) } : t);
    const out: Partial<ArrowShape> = {
      x: next.x,
      y: next.y,
      w: Math.max(0, next.w),
      h: Math.max(0, next.h),
      start: term(init.start),
      end: term(init.end),
    };
    if (init.route) out.route = init.route.map(map);
    return out;
  },

  anchors() {
    return basicAnchors();
  },

  toSvg(s, resolve) {
    const local = toLocalRoute(s);
    if (local.length < 2) return '';
    const sw = strokeWidthOf(s.style.strokeWidth);
    const heads = buildHeads(s, local, sw);
    const base = trimmed(local, trimFor(s.startHead, sw), trimFor(s.endHead, sw));
    const d = s.routing === 'curved' && base.length >= 3 ? curveD(smoothPath(base)) : polyD(base, false);
    const color = esc(resolve(s.style.stroke));
    let out = `<path d="${d}" fill="none" ${svgStrokeAttrs(s.style, resolve)}/>`;
    for (const h of heads) {
      if (h.kind === 'circle') {
        const c = h.pts[0] as Vec;
        out += `<circle cx="${num(c.x)}" cy="${num(c.y)}" r="${num(h.r)}" fill="${color}"/>`;
      } else if (h.kind === 'fill') {
        out += `<path d="${polyD(h.pts, true)}" fill="${color}" stroke="${color}" stroke-width="${num(sw)}" stroke-linejoin="round"/>`;
      } else {
        out += `<path d="${polyD(h.pts, false)}" fill="none" stroke="${color}" stroke-width="${num(sw)}" stroke-linecap="round" stroke-linejoin="round"/>`;
      }
    }
    if (s.label.text) {
      const mid = midpoint(local);
      const box: Rect = { x: mid.x - 110, y: mid.y - s.label.fontSize, w: 220, h: s.label.fontSize * 2 };
      out += svgText({ ...s.label, align: 'center', valign: 'middle' }, box, resolve);
    }
    return `<g opacity="${s.opacity}">${out}</g>`;
  },
};
