/**
 * Geo shapes (12 kinds) plus the helpers every other shape util shares:
 * stroke widths, dash patterns, text layout, semantic-zoom detail tiers,
 * bounds padding and SVG attribute emission.
 */

import { distToPolyline, pointInPolygon, rotatedBounds } from '@/core/geometry';
import {
  AVG_CHAR_EM,
  BAR_HEIGHT_EM,
  FADE_BAND,
  LABEL_LEGIBLE_FONT_PX,
  LABEL_NONE_FONT_PX,
  LABEL_TRUNCATED,
  baseTextOf,
  fitChars,
  labelMode,
  newTextBlend,
  textBlend,
  type TextBlend,
} from '@/render/semantic';
import type {
  Color,
  DetailTier,
  GeoKind,
  GeoShape,
  Rect,
  Shape,
  ShapeBase,
  ShapeStyle,
  StrokeWidth,
  TextProps,
  Vec,
} from '@/core/types';
import type { ColorResolver, Painter, TextRun } from '@/render/backends/types';
import type { DrawContext, ShapeUtil } from '@/render/shapes';
import { hachureFor, hashString, jitterAmount, jitterPoints } from '@/render/shapes/hachure';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const STROKE_WORLD: Record<StrokeWidth, number> = { s: 2, m: 3.5, l: 6, xl: 10 };

export function strokeWidthOf(s: StrokeWidth): number {
  return STROKE_WORLD[s];
}

/** Dash array in local units for a given style and stroke width; null = solid. */
export function dashOf(dash: ShapeStyle['dash'], w: number): number[] | null {
  if (dash === 'dashed') return [w * 3.2, w * 2.4];
  if (dash === 'dotted') return [0.01, w * 2.2];
  return null;
}

export const LINE_HEIGHT = 1.25;
/** Below this on-screen height (CSS px) labels are skipped entirely. */
export const LABEL_MIN_PX = 10;

export function textRunOf(props: TextProps, maxWidth: number | null, text?: string): TextRun {
  return {
    text: text ?? props.text,
    font: props.font,
    size: props.fontSize,
    bold: props.bold,
    italic: props.italic,
    align: props.align,
    maxWidth,
    lineHeight: LINE_HEIGHT,
  };
}

/** Draw wrapped text inside `box`, honouring align / valign. */
export function drawTextBox(
  p: Painter,
  color: string,
  props: TextProps,
  text: string,
  box: Rect,
  size = props.fontSize,
  wrap = true,
): void {
  if (!text || box.w <= 0 || box.h <= 0) return;
  const run = textRunOf(size === props.fontSize ? props : { ...props, fontSize: size }, wrap ? box.w : null, text);
  const m = p.measureText(run);
  let y = box.y;
  if (props.valign === 'middle') y = box.y + (box.h - m.h) / 2;
  else if (props.valign === 'bottom') y = box.y + box.h - m.h;
  const x = props.align === 'left' ? box.x : props.align === 'right' ? box.x + box.w : box.x + box.w / 2;
  p.drawText(run, x, y, color);
}

export interface DetailState {
  tier: DetailTier;
  /** 0..1 cross-fade progress of the tier. */
  alpha: number;
}

/**
 * The highest detail tier whose minPx is satisfied, cross-fading across a band
 * around the threshold (0.8x..1.2x) so it never pops.
 */
export function activeDetail(detail: DetailTier[] | undefined, onScreenPx: number): DetailState | null {
  if (!detail || detail.length === 0) return null;
  for (let i = detail.length - 1; i >= 0; i--) {
    const t = detail[i] as DetailTier;
    const a = (onScreenPx - t.minPx * 0.8) / (t.minPx * 0.4);
    if (a > 0) return { tier: t, alpha: a >= 1 ? 1 : a };
  }
  return null;
}

const labelBlend: TextBlend = newTextBlend();
/** Font px at which the glyph layer has fully replaced the grey bar. */
const LABEL_SOLID_FONT_PX = LABEL_LEGIBLE_FONT_PX * (1 + FADE_BAND);

function firstLineOf(text: string): string {
  const nl = text.indexOf('\n');
  return nl < 0 ? text : text.slice(0, nl);
}

function paintLabelText(
  p: Painter,
  color: string,
  props: TextProps,
  text: string,
  box: Rect,
  size: number,
  wrap: boolean,
  mode: number,
  fontPx: number,
  pxPerLocal: number,
): void {
  if (mode === LABEL_TRUNCATED) {
    let line = firstLineOf(text);
    const fit = fitChars(fontPx, box.w * pxPerLocal);
    if (line.length > fit || line.length < text.length) {
      line = line.slice(0, Math.max(1, Math.min(line.length, fit) - 1)) + '…';
    }
    drawTextBox(p, color, props, line, box, size, false);
    return;
  }
  drawTextBox(p, color, props, text, box, size, wrap);
}

/** Grey placeholder lines standing in for text too small to read. */
function drawLabelBars(
  p: Painter,
  color: string,
  props: TextProps,
  text: string,
  box: Rect,
  size: number,
  wrap: boolean,
  alpha: number,
): void {
  if (text.length === 0 || box.w <= 0 || box.h <= 0) return;
  const lineH = size * LINE_HEIGHT;
  const barH = size * BAR_HEIGHT_EM;
  const est = text.length * size * AVG_CHAR_EM;
  let lines: number;
  if (wrap) {
    lines = Math.max(1, Math.ceil(est / box.w));
  } else {
    lines = 1;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
  }
  const fitLines = Math.max(1, Math.floor(box.h / lineH));
  if (lines > fitLines) lines = fitLines;
  if (lines > 8) lines = 8;
  const total = lines * lineH;
  let y = box.y;
  if (props.valign === 'middle') y = box.y + (box.h - total) / 2;
  else if (props.valign === 'bottom') y = box.y + box.h - total;
  p.beginPath();
  for (let i = 0; i < lines; i++) {
    let len = wrap ? Math.min(box.w, est - i * box.w) : Math.min(box.w, est / lines);
    if (!(len > 0)) len = Math.min(box.w, est);
    const x = props.align === 'left' ? box.x : props.align === 'right' ? box.x + box.w - len : box.x + (box.w - len) / 2;
    p.rect(x, y + i * lineH + (lineH - barH) / 2, len, barH);
  }
  p.setAlpha(alpha);
  p.fill(color);
}

/**
 * Draws `props.text` and any semantic-zoom detail into `box`, with cross-fade.
 * `baseAlpha` is the shape opacity.
 *
 * The label policy lives in render/semantic.ts, judged on the RENDERED FONT
 * size: below 2px nothing; 2..7px a grey bar per line; 7..11px one truncated
 * line when the text does not fit; 11px+ the full wrapped text. The bar hands
 * over to glyphs through a 7..8.75px cross-fade, and detail tiers blend with
 * the semantic.ts helpers, so nothing pops as you zoom.
 */
export function drawLabel(
  p: Painter,
  ctx: DrawContext,
  shape: ShapeBase,
  props: TextProps,
  box: Rect,
  baseAlpha: number,
  size = props.fontSize,
  wrap = true,
  _minPx = LABEL_MIN_PX,
): void {
  const pxPerLocal = ctx.view.scale / ctx.view.dpr;
  const fontPx = size * pxPerLocal;
  if (!(fontPx >= LABEL_NONE_FONT_PX)) return;

  const sh = shape as Shape;
  const tb = textBlend(sh, ctx.onScreenPx, labelBlend);
  const color = ctx.resolve(props.color);

  if (fontPx < LABEL_SOLID_FONT_PX) {
    // Bar (and, near 7px, the bar fading out as glyphs fade in).
    const g = fontPx <= LABEL_LEGIBLE_FONT_PX ? 0 : smooth((fontPx - LABEL_LEGIBLE_FONT_PX) / (LABEL_SOLID_FONT_PX - LABEL_LEGIBLE_FONT_PX));
    let barText = baseTextOf(sh);
    if (tb.to.length > barText.length) barText = tb.to;
    if (tb.from.length > barText.length) barText = tb.from;
    if (g < 1) drawLabelBars(p, color, props, barText, box, size, wrap, baseAlpha * (1 - g) * BAR_ALPHA);
    if (g <= 0) {
      p.setAlpha(baseAlpha);
      return;
    }
    const mode = labelMode(fontPx, box.w * pxPerLocal, barText.length);
    if (tb.fromAlpha > 0 && tb.from) {
      p.setAlpha(baseAlpha * tb.fromAlpha * g);
      paintLabelText(p, color, props, tb.from, box, size, wrap, mode, fontPx, pxPerLocal);
    }
    if (tb.toAlpha > 0 && tb.to) {
      p.setAlpha(baseAlpha * tb.toAlpha * g);
      paintLabelText(p, color, props, tb.to, box, size, wrap, mode, fontPx, pxPerLocal);
    }
    p.setAlpha(baseAlpha);
    return;
  }

  let chars = tb.to.length;
  if (tb.from.length > chars) chars = tb.from.length;
  const mode = labelMode(fontPx, box.w * pxPerLocal, chars);
  if (tb.fromAlpha > 0 && tb.from) {
    p.setAlpha(baseAlpha * tb.fromAlpha);
    paintLabelText(p, color, props, tb.from, box, size, wrap, mode, fontPx, pxPerLocal);
  }
  if (tb.toAlpha > 0 && tb.to) {
    p.setAlpha(baseAlpha * tb.toAlpha);
    paintLabelText(p, color, props, tb.to, box, size, wrap, mode, fontPx, pxPerLocal);
  }
  p.setAlpha(baseAlpha);
}

const BAR_ALPHA = 0.4;
function smooth(x: number): number {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return t * t * (3 - 2 * t);
}

/** World bounds of the local box padded by `pad` on every side, rotated. */
export function paddedBounds(shape: ShapeBase, pad: number): Rect {
  return rotatedBounds(
    { x: shape.x - pad, y: shape.y - pad, w: shape.w + pad * 2, h: shape.h + pad * 2 },
    shape.rotation,
  );
}

/** Default resize: adopt the new box. */
export function boxResize(next: Rect): { x: number; y: number; w: number; h: number } {
  return { x: next.x, y: next.y, w: Math.max(1, next.w), h: Math.max(1, next.h) };
}

export function basicAnchors(): Vec[] {
  return [
    { x: 0.5, y: 0 },
    { x: 1, y: 0.5 },
    { x: 0.5, y: 1 },
    { x: 0, y: 0.5 },
    { x: 0.5, y: 0.5 },
  ];
}

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function num(n: number): string {
  return String(Math.round(n * 100) / 100);
}

export function polyD(pts: readonly Vec[], closed: boolean): string {
  let d = '';
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i] as Vec;
    d += (i === 0 ? 'M' : 'L') + num(p.x) + ' ' + num(p.y);
  }
  return closed ? d + 'Z' : d;
}

export function svgStrokeAttrs(style: ShapeStyle, resolve: ColorResolver): string {
  const w = strokeWidthOf(style.strokeWidth);
  const dash = dashOf(style.dash, w);
  let a = `stroke="${esc(resolve(style.stroke))}" stroke-width="${num(w)}" stroke-linejoin="round" stroke-linecap="round"`;
  if (dash) a += ` stroke-dasharray="${dash.map(num).join(' ')}"`;
  return a;
}

export function svgFillAttrs(style: ShapeStyle, resolve: ColorResolver): string {
  if (style.fillStyle === 'none') return 'fill="none"';
  const c = esc(resolve(style.fill));
  if (style.fillStyle === 'solid') return `fill="${c}"`;
  return `fill="${c}" fill-opacity="${style.fillStyle === 'semi' ? 0.3 : 0.18}"`;
}

const FONT_CSS: Record<TextProps['font'], string> = {
  sans: 'system-ui, sans-serif',
  serif: 'Georgia, serif',
  mono: 'ui-monospace, Consolas, monospace',
  hand: '"Comic Sans MS", cursive',
};

/** Naive SVG text (splits on newlines only; no measurement available here). */
export function svgText(props: TextProps, box: Rect, resolve: ColorResolver, text = props.text): string {
  if (!text) return '';
  const lines = text.split('\n');
  const lh = props.fontSize * LINE_HEIGHT;
  const anchor = props.align === 'left' ? 'start' : props.align === 'right' ? 'end' : 'middle';
  const x = props.align === 'left' ? box.x : props.align === 'right' ? box.x + box.w : box.x + box.w / 2;
  const total = lines.length * lh;
  const top =
    props.valign === 'top' ? box.y : props.valign === 'bottom' ? box.y + box.h - total : box.y + (box.h - total) / 2;
  let out = `<text font-family="${esc(FONT_CSS[props.font])}" font-size="${num(props.fontSize)}"${
    props.bold ? ' font-weight="bold"' : ''
  }${props.italic ? ' font-style="italic"' : ''} fill="${esc(resolve(props.color))}" text-anchor="${anchor}">`;
  for (let i = 0; i < lines.length; i++) {
    out += `<tspan x="${num(x)}" y="${num(top + i * lh + props.fontSize)}">${esc(lines[i] as string)}</tspan>`;
  }
  return out + '</text>';
}

export function defaultStyle(): ShapeStyle {
  return {
    stroke: 't:ink',
    fill: 't:accent3',
    fillStyle: 'none',
    strokeWidth: 'm',
    dash: 'solid',
    sketchiness: 0,
  };
}

export function defaultText(over: Partial<TextProps> = {}): TextProps {
  return {
    text: '',
    font: 'sans',
    fontSize: 18,
    bold: false,
    italic: false,
    align: 'center',
    valign: 'middle',
    color: 't:ink' as Color,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Geometry per kind
// ---------------------------------------------------------------------------

function arcPts(cx: number, cy: number, rx: number, ry: number, a0: number, a1: number, steps: number): Vec[] {
  const out: Vec[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    out.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  }
  return out;
}

export function roundRectRadius(w: number, h: number): number {
  return Math.min(w, h) * 0.18;
}

function roundRectPts(w: number, h: number, r: number, tail?: Vec[]): Vec[] {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  if (r === 0) {
    return [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, ...(tail ?? []), { x: 0, y: h }];
  }
  const q = Math.PI / 2;
  return [
    ...arcPts(r, r, r, r, 2 * q, 3 * q, 6),
    ...arcPts(w - r, r, r, r, 3 * q, 4 * q, 6),
    ...arcPts(w - r, h - r, r, r, 0, q, 6),
    ...(tail ?? []),
    ...arcPts(r, h - r, r, r, q, 2 * q, 6),
  ];
}

function cloudPts(w: number, h: number): Vec[] {
  const n = Math.max(7, Math.min(14, Math.round(2 + ((w + h) / Math.max(1, Math.min(w, h))) * 3)));
  const a = 0.86;
  const c = 2 - a * Math.cos(Math.PI / n);
  const cx = w / 2;
  const cy = h / 2;
  const out: Vec[] = [];
  const steps = 14;
  for (let i = 0; i < n; i++) {
    const t0 = (i / n) * Math.PI * 2 - Math.PI / 2;
    const t1 = ((i + 1) / n) * Math.PI * 2 - Math.PI / 2;
    const tm = (t0 + t1) / 2;
    const p0 = { x: cx + Math.cos(t0) * cx * a, y: cy + Math.sin(t0) * cy * a };
    const p1 = { x: cx + Math.cos(t1) * cx * a, y: cy + Math.sin(t1) * cy * a };
    const cp = { x: cx + Math.cos(tm) * cx * c, y: cy + Math.sin(tm) * cy * c };
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const u = 1 - t;
      out.push({
        x: u * u * p0.x + 2 * u * t * cp.x + t * t * p1.x,
        y: u * u * p0.y + 2 * u * t * cp.y + t * t * p1.y,
      });
    }
  }
  return out;
}

/** Regular n-gon stretched so it exactly fills the w x h box. */
function ngon(w: number, h: number, n: number): Vec[] {
  const pts: Vec[] = [];
  let minY = Infinity;
  let maxY = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    const p = { x: Math.cos(a), y: Math.sin(a) };
    pts.push(p);
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  return pts.map((p) => ({ x: ((p.x - minX) / (maxX - minX)) * w, y: ((p.y - minY) / (maxY - minY)) * h }));
}

function starPts(w: number, h: number): Vec[] {
  const out: Vec[] = [];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2 - Math.PI / 2;
    const r = i % 2 === 0 ? 1 : 0.42;
    out.push({ x: w / 2 + Math.cos(a) * r * (w / 2), y: h / 2 + Math.sin(a) * r * (h / 2) });
  }
  return out;
}

export interface GeoGeometry {
  /** Closed outline, local units. */
  poly: Vec[];
  /** Extra open polylines drawn as strokes (e.g. cylinder front rim). */
  extra: Vec[][];
}

export function geoGeometry(kind: GeoKind, w: number, h: number): GeoGeometry {
  switch (kind) {
    case 'rect':
      return {
        poly: [
          { x: 0, y: 0 },
          { x: w, y: 0 },
          { x: w, y: h },
          { x: 0, y: h },
        ],
        extra: [],
      };
    case 'roundRect':
      return { poly: roundRectPts(w, h, roundRectRadius(w, h)), extra: [] };
    case 'ellipse':
      return { poly: arcPts(w / 2, h / 2, w / 2, h / 2, 0, Math.PI * 2, 64).slice(0, 64), extra: [] };
    case 'triangle':
      return {
        poly: [
          { x: w / 2, y: 0 },
          { x: w, y: h },
          { x: 0, y: h },
        ],
        extra: [],
      };
    case 'diamond':
      return {
        poly: [
          { x: w / 2, y: 0 },
          { x: w, y: h / 2 },
          { x: w / 2, y: h },
          { x: 0, y: h / 2 },
        ],
        extra: [],
      };
    case 'pentagon':
      return { poly: ngon(w, h, 5), extra: [] };
    case 'hexagon':
      return {
        poly: [
          { x: w * 0.25, y: 0 },
          { x: w * 0.75, y: 0 },
          { x: w, y: h / 2 },
          { x: w * 0.75, y: h },
          { x: w * 0.25, y: h },
          { x: 0, y: h / 2 },
        ],
        extra: [],
      };
    case 'star':
      return { poly: starPts(w, h), extra: [] };
    case 'cloud':
      return { poly: cloudPts(w, h), extra: [] };
    case 'cylinder': {
      const cap = Math.min(h * 0.15, w * 0.25);
      const top = arcPts(w / 2, cap, w / 2, cap, Math.PI, Math.PI * 2, 24);
      const bottom = arcPts(w / 2, h - cap, w / 2, cap, 0, Math.PI, 24);
      return { poly: [...top, ...bottom], extra: [arcPts(w / 2, cap, w / 2, cap, 0, Math.PI, 24)] };
    }
    case 'blockArrow': {
      const hl = Math.min(w * 0.4, h * 0.6);
      return {
        poly: [
          { x: 0, y: h * 0.25 },
          { x: w - hl, y: h * 0.25 },
          { x: w - hl, y: 0 },
          { x: w, y: h / 2 },
          { x: w - hl, y: h },
          { x: w - hl, y: h * 0.75 },
          { x: 0, y: h * 0.75 },
        ],
        extra: [],
      };
    }
    case 'speechBubble': {
      const bh = h * 0.78;
      return {
        poly: roundRectPts(w, bh, Math.min(w, bh) * 0.15, [
          { x: w * 0.5, y: bh },
          { x: w * 0.2, y: h },
          { x: w * 0.3, y: bh },
        ]),
        extra: [],
      };
    }
  }
}

/** Fraction of the box in which a label comfortably fits, per kind. */
const LABEL_INSET: Record<GeoKind, number> = {
  rect: 0.92,
  roundRect: 0.9,
  ellipse: 0.7,
  triangle: 0.5,
  diamond: 0.55,
  pentagon: 0.65,
  hexagon: 0.7,
  star: 0.45,
  cloud: 0.65,
  cylinder: 0.85,
  blockArrow: 0.7,
  speechBubble: 0.85,
};

export function labelBox(kind: GeoKind, w: number, h: number): Rect {
  const f = LABEL_INSET[kind];
  const bw = Math.max(1, w * f - 8);
  const bh = Math.max(1, h * f - 8);
  let cy = h / 2;
  if (kind === 'triangle') cy = h * 0.62;
  else if (kind === 'speechBubble') cy = h * 0.39;
  else if (kind === 'cylinder') cy = h * 0.58;
  return { x: (w - bw) / 2, y: cy - bh / 2, w: bw, h: bh };
}

interface GeoCacheEntry {
  sig: string;
  /** Exact outline (hit testing, hachure source). */
  base: GeoGeometry;
  /** Outline as drawn (jittered when sketchy). */
  drawn: Vec[];
  extra: Vec[][];
}

const geoCache = new Map<string, GeoCacheEntry>();
const GEO_CACHE_LIMIT = 6000;

function getEntry(s: GeoShape): GeoCacheEntry {
  const sk = s.style.sketchiness;
  const sig = `${s.geo}|${s.w}|${s.h}|${sk}`;
  const hit = geoCache.get(s.id);
  if (hit && hit.sig === sig) return hit;
  const base = geoGeometry(s.geo, s.w, s.h);
  const seed = hashString(s.id);
  const amp = jitterAmount(sk, Math.min(s.w, s.h));
  const drawn = sk === 0 ? base.poly : jitterPoints(base.poly, true, seed, amp);
  const extra = sk === 0 ? base.extra : base.extra.map((e, i) => jitterPoints(e, false, seed + i + 1, amp));
  if (!hit && geoCache.size >= GEO_CACHE_LIMIT) geoCache.clear();
  const entry = { sig, base, drawn, extra };
  geoCache.set(s.id, entry);
  return entry;
}

function isNative(s: GeoShape): boolean {
  return s.style.sketchiness === 0 && (s.geo === 'rect' || s.geo === 'roundRect' || s.geo === 'ellipse');
}

function traceGeo(p: Painter, s: GeoShape, e: GeoCacheEntry): void {
  p.beginPath();
  if (isNative(s)) {
    if (s.geo === 'rect') p.rect(0, 0, s.w, s.h);
    else if (s.geo === 'roundRect') p.roundRect(0, 0, s.w, s.h, roundRectRadius(s.w, s.h));
    else p.ellipse(s.w / 2, s.h / 2, s.w / 2, s.h / 2);
    return;
  }
  const pts = e.drawn;
  for (let i = 0; i < pts.length; i++) {
    const q = pts[i] as Vec;
    if (i === 0) p.moveTo(q.x, q.y);
    else p.lineTo(q.x, q.y);
  }
  p.closePath();
}

function drawFillAndStroke(p: Painter, s: GeoShape, e: GeoCacheEntry, ctx: DrawContext): void {
  const st = s.style;
  const sw = strokeWidthOf(st.strokeWidth);
  if (st.fillStyle !== 'none') {
    const fc = ctx.resolve(st.fill);
    if (st.fillStyle === 'hachure') {
      const gap = Math.max(6, sw * 3.2);
      const hp = hachureFor(s.id, e.sig + '|' + gap, () => e.drawn, gap, st.sketchiness, Math.min(s.w, s.h));
      p.save();
      traceGeo(p, s, e);
      p.clip();
      p.strokeCached(hp, fc, { width: Math.max(1, sw * 0.5), cap: 'round' });
      p.restore();
    } else {
      traceGeo(p, s, e);
      if (st.fillStyle === 'semi') {
        p.setAlpha(s.opacity * 0.3);
        p.fill(fc);
        p.setAlpha(s.opacity);
      } else {
        p.fill(fc);
      }
    }
  }
  const sc = ctx.resolve(st.stroke);
  const opts = { width: sw, join: 'round' as const, cap: 'round' as const, dash: dashOf(st.dash, sw) };
  traceGeo(p, s, e);
  p.stroke(sc, opts);
  for (const line of e.extra) {
    p.beginPath();
    for (let i = 0; i < line.length; i++) {
      const q = line[i] as Vec;
      if (i === 0) p.moveTo(q.x, q.y);
      else p.lineTo(q.x, q.y);
    }
    p.stroke(sc, opts);
  }
}

export const geoUtil: ShapeUtil<GeoShape> = {
  type: 'geo',
  filled: true,
  canEditText: true,

  defaults() {
    return {
      type: 'geo',
      geo: 'rect',
      x: 0,
      y: 0,
      w: 160,
      h: 100,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      style: defaultStyle(),
      label: defaultText(),
    };
  },

  bounds(s) {
    const sw = strokeWidthOf(s.style.strokeWidth);
    const pad = sw / 2 + jitterAmount(s.style.sketchiness, Math.min(s.w, s.h)) + (s.geo === 'star' ? sw : 0) + 0.5;
    return paddedBounds(s, pad);
  },

  draw(s, p, ctx) {
    if (s.w <= 0 || s.h <= 0) return;
    const e = getEntry(s);
    p.save();
    p.setAlpha(s.opacity);
    drawFillAndStroke(p, s, e, ctx);
    if (s.label.text || s.detail) {
      drawLabel(p, ctx, s, s.label, labelBox(s.geo, s.w, s.h), s.opacity);
    }
    p.restore();
  },

  hitTest(s, local, tol) {
    const sw = strokeWidthOf(s.style.strokeWidth);
    const t = tol + sw / 2;
    const area = s.style.fillStyle !== 'none' || s.label.text.length > 0;
    if (s.geo === 'ellipse') {
      const rx = s.w / 2;
      const ry = s.h / 2;
      const dx = (local.x - rx) / (rx + t);
      const dy = (local.y - ry) / (ry + t);
      if (dx * dx + dy * dy > 1) return false;
      if (area) return true;
      const ix = rx - t;
      const iy = ry - t;
      if (ix <= 0 || iy <= 0) return true;
      const ex = (local.x - rx) / ix;
      const ey = (local.y - ry) / iy;
      return ex * ex + ey * ey >= 1;
    }
    if (s.geo === 'rect') {
      const inside = local.x >= -t && local.y >= -t && local.x <= s.w + t && local.y <= s.h + t;
      if (!inside) return false;
      if (area) return true;
      return local.x <= t || local.y <= t || local.x >= s.w - t || local.y >= s.h - t;
    }
    const poly = getEntry(s).base.poly;
    if (area && pointInPolygon(local, poly)) return true;
    return distToPolyline(local, poly, true) <= t;
  },

  resize(_s, next) {
    return boxResize(next);
  },

  anchors() {
    return basicAnchors();
  },

  toSvg(s, resolve) {
    const attrs = `${svgFillAttrs(s.style, resolve)} ${svgStrokeAttrs(s.style, resolve)}`;
    let out: string;
    if (s.geo === 'rect') out = `<rect x="0" y="0" width="${num(s.w)}" height="${num(s.h)}" ${attrs}/>`;
    else if (s.geo === 'roundRect') {
      const r = roundRectRadius(s.w, s.h);
      out = `<rect x="0" y="0" width="${num(s.w)}" height="${num(s.h)}" rx="${num(r)}" ry="${num(r)}" ${attrs}/>`;
    } else if (s.geo === 'ellipse') {
      out = `<ellipse cx="${num(s.w / 2)}" cy="${num(s.h / 2)}" rx="${num(s.w / 2)}" ry="${num(s.h / 2)}" ${attrs}/>`;
    } else {
      const g = geoGeometry(s.geo, s.w, s.h);
      out = `<path d="${polyD(g.poly, true)}" ${attrs}/>`;
      for (const line of g.extra) {
        out += `<path d="${polyD(line, false)}" fill="none" ${svgStrokeAttrs(s.style, resolve)}/>`;
      }
    }
    if (s.label.text) out += svgText(s.label, labelBox(s.geo, s.w, s.h), resolve);
    return `<g opacity="${s.opacity}">${out}</g>`;
  },
};
