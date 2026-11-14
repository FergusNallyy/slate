/**
 * Gallery thumbnails — a small, deterministic, yielding renderer for a board.
 *
 * The gallery shows a card per board. This module makes the picture for that
 * card and writes it through BoardFs.writeThumb. It is a cut-down copy of the
 * live renderer's loop (renderer.ts) drawing into an offscreen surface, with
 * three differences: it frames the board's CONTENT rather than the camera, it
 * never reads the live DOM (the theme is an option), and it is budgeted so a
 * 20,000-shape board cannot stall the app.
 *
 * Budgets (all tunable, all exported):
 *   THUMB_MAX_SHAPES  2000  hard ceiling on shapes drawn into one thumbnail.
 *                           When more are on screen, the largest on-screen
 *                           shapes are kept (ties broken by z-order and id), so
 *                           the picture still reads. Kept shapes are then drawn
 *                           in z-order so layering stays correct.
 *   THUMB_MIN_PX      0.5   shapes whose longest side is under this many CSS px
 *                           in the thumbnail are dropped: they contribute
 *                           nothing visible.
 *   THUMB_PROXY_PX    1.5   shapes under this many CSS px draw as one flat
 *                           proxy rect instead of their real geometry.
 *   THUMB_BATCH       150   shapes drawn per chunk before the scheduler yields
 *                           a macrotask, so the main thread is never blocked
 *                           for a whole board.
 *
 * PRECISION: all geometry handed to a Painter is reduced against the view
 * origin in float64 first (see shapeDeviceTransform), the same rule the live
 * renderer follows. A board whose content sits at x = 1e9 thumbnails correctly.
 *
 * Determinism: no Math.random, no clocks in the output. The same doc and
 * options always produce the same picture.
 *
 * Failure policy: a thumbnail is decoration. renderThumbnail may reject;
 * queueThumbnail never does, and saving or opening a board must never depend on
 * it.
 */

import type { BoardFs } from '@/io/fs';
import type {
  BackgroundStyle,
  BoardId,
  Color,
  Doc,
  Page,
  PageId,
  Rect,
  Shape,
  ViewState,
} from '@/core/types';
import type { ColorResolver, Painter, RendererBackend } from '@/render/backends/types';
import type { DrawContext } from '@/render/shapes';
import { shapeBounds } from '@/core/navigation';
import { byIndex } from '@/core/ids';
import { drawBackground } from '@/render/background';
import { createCanvas2DBackend } from '@/render/backends/canvas2d';
import { getShapeUtil, hasShapeUtil } from '@/render/shapes';
import { resolveWith } from '@/ui/theme';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

export const THUMB_WIDTH = 480;
export const THUMB_HEIGHT = 300;
/** CSS px of margin between the content and the thumbnail edge. */
export const THUMB_PADDING = 16;
/** WebP quality, 0..1. */
export const THUMB_QUALITY = 0.85;
/** Hard ceiling on shapes drawn into one thumbnail. */
export const THUMB_MAX_SHAPES = 2000;
/** Shapes whose longest side is under this many CSS px are dropped. */
export const THUMB_MIN_PX = 0.5;
/** Shapes under this many CSS px draw as a flat proxy rect. */
export const THUMB_PROXY_PX = 1.5;
/** Shapes per chunk between yields. */
export const THUMB_BATCH = 150;
/** Fit never zooms in past this many CSS px per world unit. */
export const THUMB_MAX_FIT_SCALE = 4;
/** Background patterns are drawn at this fraction of their configured contrast. */
export const THUMB_BG_FACTOR = 0.5;
/** Past this many device px, a shape is drawn as a clipped proxy (renderer.ts HUGE_SCALE_THRESHOLD). */
const HUGE_DEVICE_PX = 1e5;

const DEFAULT_BACKGROUND: BackgroundStyle = { kind: 'dots', step: 20, contrast: 0.5 };

// ---------------------------------------------------------------------------
// Palettes
//
// Static tables mirroring the --t-* values in styles/tokens.css, so a thumbnail
// can be made for either theme without reading the live DOM. KEEP IN SYNC with
// tokens.css; the palette test pins a few values to catch drift.
// ---------------------------------------------------------------------------

export type ThumbTheme = 'light' | 'dark';

const LIGHT_ACCENTS = [
  '#2f6fed', '#2aa198', '#19a974', '#7a5af5', '#d9480f', '#e03131',
  '#c2255c', '#f08c00', '#5c7cfa', '#0b7285', '#495057', '#846358',
];
const DARK_ACCENTS = [
  '#6d9bff', '#4fd1c5', '#4ade80', '#a78bfa', '#fb923c', '#f87171',
  '#f472b6', '#fbbf24', '#93acff', '#45b6cc', '#b4b4bd', '#c4a08f',
];

function buildPalette(
  base: { ink: string; inkMuted: string; surface: string; surfaceAlt: string; grid: string },
  accents: readonly string[],
): Record<string, string> {
  const table: Record<string, string> = {
    '--t-ink': base.ink,
    '--t-inkMuted': base.inkMuted,
    '--t-surface': base.surface,
    '--t-surfaceAlt': base.surfaceAlt,
    '--t-grid': base.grid,
    '--t-transparent': 'rgb(0 0 0 / 0%)',
  };
  accents.forEach((c, i) => {
    table[`--t-accent${i + 1}`] = c;
  });
  return table;
}

export const THUMB_PALETTES: Readonly<Record<ThumbTheme, Readonly<Record<string, string>>>> = {
  light: buildPalette(
    { ink: '#1a1a1e', inkMuted: '#6b6b76', surface: '#ffffff', surfaceAlt: '#f4f4f6', grid: '#c9c9d2' },
    LIGHT_ACCENTS,
  ),
  dark: buildPalette(
    { ink: '#ececf1', inkMuted: '#9a9aa6', surface: '#1b1b20', surfaceAlt: '#26262d', grid: '#3a3a44' },
    DARK_ACCENTS,
  ),
};

const RESOLVERS: Readonly<Record<ThumbTheme, ColorResolver>> = {
  light: (c: Color) => resolveWith(THUMB_PALETTES.light, c),
  dark: (c: Color) => resolveWith(THUMB_PALETTES.dark, c),
};

// ---------------------------------------------------------------------------
// Pure maths — exported and testable in node with no canvas.
// ---------------------------------------------------------------------------

function isFiniteRect(r: Rect): boolean {
  return (
    Number.isFinite(r.x) &&
    Number.isFinite(r.y) &&
    Number.isFinite(r.w) &&
    Number.isFinite(r.h) &&
    r.w >= 0 &&
    r.h >= 0
  );
}

function unionRect(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: x1 - x, h: y1 - y };
}

/**
 * Union of the world bounds of every visible shape. Hidden shapes are skipped.
 * Groups are skipped too: a group has no visual of its own and its box is only
 * the union of its children, which are already counted. Null when nothing is
 * visible.
 */
export function pageContentBounds(shapes: Iterable<Shape>): Rect | null {
  let acc: Rect | null = null;
  for (const shape of shapes) {
    if (shape.hidden || shape.type === 'group') continue;
    const b = shapeBounds(shape);
    if (!isFiniteRect(b)) continue;
    acc = acc === null ? { x: b.x, y: b.y, w: b.w, h: b.h } : unionRect(acc, b);
  }
  return acc;
}

/** How the content is placed in the thumbnail. */
export interface ThumbFit {
  /** CSS px per world unit (before dpr). */
  scale: number;
  /** World coordinate at the thumbnail's top-left corner. */
  originX: number;
  originY: number;
}

/**
 * Fit a content box into a width x height CSS-px frame with `padding` on every
 * side, centred. The scale is the larger of the two axis fits (so the content
 * fills the frame on its tighter axis) and never zooms in past `maxScale`, so a
 * lone small note does not blow up to fill the whole card.
 *
 * Degenerate boxes (zero width and height) get scale 1 centred on the point.
 * The returned origin is computed from the centre in float64, so a box a
 * billion units from the origin still lands exactly centred.
 */
export function fitContent(
  content: Rect,
  width: number,
  height: number,
  padding: number = THUMB_PADDING,
  maxScale: number = THUMB_MAX_FIT_SCALE,
): ThumbFit {
  const availW = Math.max(1, width - 2 * padding);
  const availH = Math.max(1, height - 2 * padding);
  const sx = content.w > 0 ? availW / content.w : Infinity;
  const sy = content.h > 0 ? availH / content.h : Infinity;
  let scale = Math.min(sx, sy);
  if (!Number.isFinite(scale) || scale <= 0) scale = 1;
  scale = Math.min(scale, maxScale);

  const cx = content.x + content.w / 2;
  const cy = content.y + content.h / 2;
  return {
    scale,
    originX: cx - width / 2 / scale,
    originY: cy - height / 2 / scale,
  };
}

/** The fit used for an empty board: world origin at the centre, 1 unit = 1 CSS px. */
export function emptyFit(width: number, height: number): ThumbFit {
  return { scale: 1, originX: -width / 2, originY: -height / 2 };
}

/**
 * Build the ViewState the shape utils and drawBackground expect, for a
 * thumbnail of `width` x `height` CSS px at `dpr`. Mirrors toView() in
 * core/camera.ts: `scale` is device px per world unit and dw/dh are the
 * device-pixel size of the surface.
 */
export function makeThumbView(fit: ThumbFit, width: number, height: number, dpr: number): ViewState {
  return {
    originX: fit.originX,
    originY: fit.originY,
    scale: fit.scale * dpr,
    vw: width,
    vh: height,
    dw: Math.max(1, Math.round(width * dpr)),
    dh: Math.max(1, Math.round(height * dpr)),
    dpr,
    visible: {
      x: fit.originX,
      y: fit.originY,
      w: width / fit.scale,
      h: height / fit.scale,
    },
  };
}

export interface DeviceTransform {
  tx: number;
  ty: number;
  rotation: number;
  /** Device px per local unit. */
  scale: number;
}

/**
 * The Painter transform that draws a shape's LOCAL (0,0)..(w,h) box in place.
 * Same derivation as renderer.ts#setShapeTransform: rotation is about the
 * box centre, so the painter's rotation about its local origin is corrected by
 * the centre offset. Every subtraction against the origin happens in float64
 * BEFORE the result is handed to the painter.
 */
export function shapeDeviceTransform(
  shape: Pick<Shape, 'x' | 'y' | 'w' | 'h' | 'rotation'>,
  view: Pick<ViewState, 'originX' | 'originY' | 'scale'>,
): DeviceTransform {
  const scale = view.scale;
  const rotation = shape.rotation;
  if (rotation === 0) {
    return {
      tx: (shape.x - view.originX) * scale,
      ty: (shape.y - view.originY) * scale,
      rotation: 0,
      scale,
    };
  }
  const hw = shape.w / 2;
  const hh = shape.h / 2;
  const centreDevX = (shape.x + hw - view.originX) * scale;
  const centreDevY = (shape.y + hh - view.originY) * scale;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const rotHw = scale * (cos * hw - sin * hh);
  const rotHh = scale * (sin * hw + cos * hh);
  return { tx: centreDevX - rotHw, ty: centreDevY - rotHh, rotation, scale };
}

export interface ThumbPlanStats {
  /** Shapes on the page, including hidden and groups. */
  total: number;
  /** Shapes drawn. */
  drawn: number;
  hidden: number;
  /** Dropped as under THUMB_MIN_PX. */
  tiny: number;
  /** Dropped as outside the thumbnail's visible world rect. */
  offscreen: number;
  /** Dropped by the THUMB_MAX_SHAPES ceiling. */
  ceiling: number;
}

export interface ThumbPlan {
  /** Shapes to draw, in ascending z-order. */
  shapes: Shape[];
  stats: ThumbPlanStats;
}

function idCompare(a: Shape, b: Shape): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function zCompare(a: Shape, b: Shape): number {
  return byIndex(a, b) || idCompare(a, b);
}

/**
 * The LOD and ceiling decision, as a pure function.
 *
 *  1. Hidden shapes and groups are not drawn.
 *  2. A shape whose longest side is under `minPx` CSS px (at the view's scale)
 *     contributes nothing visible and is dropped.
 *  3. A shape outside the view's visible world rect is dropped.
 *  4. If more than `maxShapes` remain, keep the most significant: the longest
 *     on-screen side, largest first, ties broken by z-order then id.
 *  5. Return the kept shapes in ascending z-order, so layering is right.
 *
 * Does not mutate `shapes`.
 */
export function planThumbShapes(
  shapes: readonly Shape[],
  view: ViewState,
  opts: { maxShapes?: number; minPx?: number } = {},
): ThumbPlan {
  const maxShapes = opts.maxShapes ?? THUMB_MAX_SHAPES;
  const minPx = opts.minPx ?? THUMB_MIN_PX;
  const cssScale = view.scale / view.dpr;
  const vis = view.visible;

  const candidates: { shape: Shape; sig: number }[] = [];
  let hidden = 0;
  let tiny = 0;
  let offscreen = 0;

  for (const shape of shapes) {
    if (shape.type === 'group') continue;
    if (shape.hidden) {
      hidden++;
      continue;
    }
    const b = shapeBounds(shape);
    if (!isFiniteRect(b)) {
      offscreen++;
      continue;
    }
    const sig = Math.max(b.w, b.h) * cssScale;
    if (!(sig >= minPx)) {
      tiny++;
      continue;
    }
    if (b.x + b.w < vis.x || b.x > vis.x + vis.w || b.y + b.h < vis.y || b.y > vis.y + vis.h) {
      offscreen++;
      continue;
    }
    candidates.push({ shape, sig });
  }

  let ceiling = 0;
  if (candidates.length > maxShapes) {
    candidates.sort((a, b) => b.sig - a.sig || zCompare(a.shape, b.shape));
    ceiling = candidates.length - maxShapes;
    candidates.length = Math.max(0, maxShapes);
  }

  const kept = candidates.map((c) => c.shape);
  kept.sort(zCompare);

  return {
    shapes: kept,
    stats: {
      total: shapes.length,
      drawn: kept.length,
      hidden,
      tiny,
      offscreen,
      ceiling,
    },
  };
}

/**
 * Whether a thumbnail must be rendered again. Pure.
 *
 * - No thumbnail yet: yes.
 * - Otherwise: yes only when the board was modified after the thumbnail was
 *   written. `thumbAt` is when the thumbnail was written, if the caller knows
 *   it. When it does not, the board's own `modifiedAt` from the library index
 *   stands in. queueThumbnail runs after a save, so the thumbnail is never
 *   older than that save and the stand-in never causes a spurious re-render.
 */
export interface ThumbStamp {
  modifiedAt: number;
  thumb: string | null;
  thumbAt?: number | null;
}

export function shouldRegenerate(meta: ThumbStamp, doc: { modifiedAt: number }): boolean {
  if (meta.thumb === null || meta.thumb === undefined || meta.thumb === '') return true;
  const written = meta.thumbAt ?? meta.modifiedAt;
  return doc.modifiedAt > written;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Scheduler — yields to the event loop between batches. Injectable for tests. */
export interface Scheduler {
  yieldNow(): Promise<void>;
}

/** Default: one macrotask, so input and paint can run between batches. */
export const macrotaskScheduler: Scheduler = {
  yieldNow: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
};

/** What the renderer paints into and then encodes. */
export interface ThumbSurface {
  painter: Painter;
  /** Encode what has been painted. The caller checks the returned Blob's `type`. */
  encode(type: 'image/webp' | 'image/png', quality: number): Promise<Blob>;
}

/** Makes a surface of the given device-pixel size, or null when unavailable. */
export type SurfaceFactory = (widthPx: number, heightPx: number) => ThumbSurface | null;

export interface ThumbOpts {
  /** CSS px. Default 480. */
  width?: number;
  /** CSS px. Default 300. */
  height?: number;
  /** Device pixel ratio. Default 1. */
  dpr?: number;
  /** Which palette to resolve tokens with. Default 'light'. Never read from the DOM. */
  theme?: ThumbTheme;
  /** Page to draw. Default the first page. Unknown ids fall back to the first page. */
  pageId?: PageId;
  /** CSS px margin around the content. Default THUMB_PADDING. */
  padding?: number;
  /** WebP quality 0..1. Default THUMB_QUALITY. */
  quality?: number;
  /** Shape ceiling. Default THUMB_MAX_SHAPES. */
  maxShapes?: number;
  /** Shapes per chunk between yields. Default THUMB_BATCH. */
  batchSize?: number;
  /** Default: a macrotask between chunks. */
  scheduler?: Scheduler;
  /** Default: an OffscreenCanvas built from createCanvas2DBackend(). */
  surface?: SurfaceFactory;
}

export interface ThumbnailResult {
  blob: Blob;
  /** 'webp' normally; 'png' when the browser could not encode webp. */
  format: 'webp' | 'png';
  width: number;
  height: number;
  stats: ThumbPlanStats & { failed: number; batches: number; empty: boolean };
}

interface Resolved {
  width: number;
  height: number;
  dpr: number;
  theme: ThumbTheme;
  pageId: PageId | undefined;
  padding: number;
  quality: number;
  maxShapes: number;
  batchSize: number;
  scheduler: Scheduler;
  surface: SurfaceFactory;
}

function positiveOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

function resolveOpts(o: ThumbOpts): Resolved {
  return {
    width: positiveOr(o.width, THUMB_WIDTH),
    height: positiveOr(o.height, THUMB_HEIGHT),
    dpr: positiveOr(o.dpr, 1),
    theme: o.theme === 'dark' ? 'dark' : 'light',
    pageId: o.pageId,
    padding: typeof o.padding === 'number' && Number.isFinite(o.padding) && o.padding >= 0 ? o.padding : THUMB_PADDING,
    quality:
      typeof o.quality === 'number' && Number.isFinite(o.quality)
        ? Math.min(1, Math.max(0, o.quality))
        : THUMB_QUALITY,
    maxShapes: Math.floor(positiveOr(o.maxShapes, THUMB_MAX_SHAPES)),
    batchSize: Math.max(1, Math.floor(positiveOr(o.batchSize, THUMB_BATCH))),
    scheduler: o.scheduler ?? macrotaskScheduler,
    surface: o.surface ?? defaultSurface,
  };
}

function pickPage(doc: Doc, pageId: PageId | undefined): Page | null {
  if (pageId !== undefined) {
    const hit = doc.pages.find((p) => p.id === pageId);
    if (hit) return hit;
  }
  return doc.pages[0] ?? null;
}

/** Faded copy of a background style. Never mutates the doc's own style. */
function faintBackground(style: BackgroundStyle): BackgroundStyle {
  return { ...style, contrast: style.contrast * THUMB_BG_FACTOR };
}

function clipToRect(p: Painter, c: Rect, view: ViewState): void {
  // Device space: reduce against the origin in float64, as the renderer does.
  p.setTransform(0, 0, 0, 1);
  p.beginPath();
  p.rect((c.x - view.originX) * view.scale, (c.y - view.originY) * view.scale, c.w * view.scale, c.h * view.scale);
  p.clip();
}

/** World rects of every FRAME ancestor, outermost first (renderer.ts#frameClipsFor). */
function frameClipsFor(shape: Shape, byId: Readonly<Record<string, Shape>>): Rect[] {
  if (shape.parent === null) return [];
  const out: Rect[] = [];
  const seen = new Set<string>();
  let cur: string | null = shape.parent;
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const anc: Shape | undefined = byId[cur];
    if (!anc) break;
    if (anc.type === 'frame') out.unshift({ x: anc.x, y: anc.y, w: anc.w, h: anc.h });
    cur = anc.parent;
  }
  return out;
}

function proxyColor(shape: Shape, resolve: ColorResolver): string {
  switch (shape.type) {
    case 'geo':
    case 'draw':
    case 'line':
    case 'arrow':
      return resolve(shape.style.stroke);
    case 'note':
    case 'frame':
      return resolve(shape.fill);
    case 'text':
      return resolve(shape.props.color);
    default:
      return '#888888';
  }
}

/** Draw one shape. The caller catches per-shape failures. */
function drawThumbShape(
  p: Painter,
  shape: Shape,
  view: ViewState,
  resolve: ColorResolver,
  drawCtx: DrawContext,
  byId: Readonly<Record<string, Shape>>,
): void {
  p.save();
  try {
    for (const clip of frameClipsFor(shape, byId)) clipToRect(p, clip, view);

    const longest = Math.max(shape.w, shape.h);
    if (view.scale * longest > HUGE_DEVICE_PX) {
      // Far larger than the thumbnail: draw only the visible part, as a proxy,
      // so float32 error in the painter never reaches the picture.
      const b = shapeBounds(shape);
      const x0 = Math.max(b.x, view.visible.x);
      const y0 = Math.max(b.y, view.visible.y);
      const x1 = Math.min(b.x + b.w, view.visible.x + view.visible.w);
      const y1 = Math.min(b.y + b.h, view.visible.y + view.visible.h);
      if (x1 > x0 && y1 > y0) {
        p.setTransform((x0 - view.originX) * view.scale, (y0 - view.originY) * view.scale, 0, view.scale);
        p.beginPath();
        p.rect(0, 0, x1 - x0, y1 - y0);
        p.fill(proxyColor(shape, resolve));
      }
      return;
    }

    const cssLongest = (longest * view.scale) / view.dpr;
    if (cssLongest < THUMB_PROXY_PX || !hasShapeUtil(shape.type)) {
      const t = shapeDeviceTransform(shape, view);
      p.setTransform(t.tx, t.ty, t.rotation, t.scale);
      p.beginPath();
      p.rect(0, 0, shape.w, shape.h);
      p.fill(proxyColor(shape, resolve));
      return;
    }

    const t = shapeDeviceTransform(shape, view);
    p.setTransform(t.tx, t.ty, t.rotation, t.scale);
    drawCtx.onScreenPx = (shape.h * view.scale) / view.dpr;
    drawCtx.selected = false;
    drawCtx.now = 0;
    getShapeUtil(shape.type).draw(shape as never, p, drawCtx);
  } finally {
    p.restore();
  }
}

function paintSurfaceFill(p: Painter, widthPx: number, heightPx: number, color: string): void {
  p.setTransform(0, 0, 0, 1);
  p.beginPath();
  p.rect(0, 0, widthPx, heightPx);
  p.fill(color);
}

function paintEmptyLabel(p: Painter, widthPx: number, heightPx: number, dpr: number, color: string): void {
  const size = 12 * dpr;
  p.setTransform(0, 0, 0, 1);
  p.drawText(
    {
      text: 'Empty board',
      font: 'sans',
      size,
      bold: false,
      italic: false,
      align: 'center',
      maxWidth: null,
      lineHeight: 1.2,
    },
    widthPx / 2,
    heightPx / 2 - size / 2,
    color,
  );
}

let sharedBackend: RendererBackend | null = null;

/**
 * Default surface: the Canvas 2D backend's offscreen painter, committed to an
 * ImageBitmap and drawn once onto an OffscreenCanvas that encodes it. The
 * encode canvas is built once, so webp and the png fallback share one paint.
 */
function defaultSurface(widthPx: number, heightPx: number): ThumbSurface | null {
  if (typeof OffscreenCanvas === 'undefined') return null;
  sharedBackend ??= createCanvas2DBackend();
  const off = sharedBackend.createOffscreen(widthPx, heightPx);
  if (!off) return null;

  const encodeCanvas = new OffscreenCanvas(widthPx, heightPx);
  const encodeCtx = encodeCanvas.getContext('2d');
  if (!encodeCtx) return null;
  let transferred = false;

  return {
    painter: off.painter,
    encode: async (type, quality) => {
      if (!transferred) {
        transferred = true;
        const bitmap = off.commit();
        try {
          encodeCtx.drawImage(bitmap, 0, 0);
        } finally {
          bitmap.close();
        }
      }
      return encodeCanvas.convertToBlob({ type, quality });
    },
  };
}

/**
 * Render a board to a thumbnail, without yielding the DOM or the live renderer.
 * Never mutates `doc`. Rejects only when no surface can be made or encoding
 * fails. Callers that must not fail use queueThumbnail.
 */
export async function renderThumbnailDetailed(doc: Doc, options: ThumbOpts = {}): Promise<ThumbnailResult> {
  const o = resolveOpts(options);
  const page = pickPage(doc, o.pageId);
  const shapesRecord: Readonly<Record<string, Shape>> = page?.shapes ?? {};
  const shapes = Object.values(shapesRecord);
  const content = pageContentBounds(shapes);

  const fit = content ? fitContent(content, o.width, o.height, o.padding) : emptyFit(o.width, o.height);
  const view = makeThumbView(fit, o.width, o.height, o.dpr);
  const widthPx = view.dw;
  const heightPx = view.dh;

  const surface = o.surface(widthPx, heightPx);
  if (!surface) throw new Error('thumbnail surface unavailable (no OffscreenCanvas)');

  const p = surface.painter;
  const resolve = RESOLVERS[o.theme];
  const dark = o.theme === 'dark';
  const palette = THUMB_PALETTES[o.theme];

  const stats: ThumbnailResult['stats'] = {
    total: shapes.length,
    drawn: 0,
    hidden: 0,
    tiny: 0,
    offscreen: 0,
    ceiling: 0,
    failed: 0,
    batches: 0,
    empty: content === null,
  };

  paintSurfaceFill(p, widthPx, heightPx, palette['--t-surface'] ?? '#ffffff');
  p.setTransform(0, 0, 0, 1);
  drawBackground(faintBackground(page?.background ?? DEFAULT_BACKGROUND), p, { view, resolve, dark });

  if (content === null) {
    paintEmptyLabel(p, widthPx, heightPx, o.dpr, palette['--t-inkMuted'] ?? '#888888');
  } else {
    const plan = planThumbShapes(shapes, view, { maxShapes: o.maxShapes });
    stats.drawn = plan.stats.drawn;
    stats.hidden = plan.stats.hidden;
    stats.tiny = plan.stats.tiny;
    stats.offscreen = plan.stats.offscreen;
    stats.ceiling = plan.stats.ceiling;

    const drawCtx: DrawContext = { view, resolve, onScreenPx: 0, selected: false, now: 0 };
    const items = plan.shapes;
    for (let start = 0; start < items.length; start += o.batchSize) {
      if (start > 0) await o.scheduler.yieldNow();
      const end = Math.min(items.length, start + o.batchSize);
      for (let i = start; i < end; i++) {
        try {
          drawThumbShape(p, items[i]!, view, resolve, drawCtx, shapesRecord);
        } catch {
          // One misbehaving shape must not cost the whole card.
          stats.failed++;
        }
      }
      stats.batches++;
    }
  }

  let blob: Blob | null = null;
  try {
    blob = await surface.encode('image/webp', o.quality);
  } catch {
    blob = null;
  }
  if (blob === null || blob.type !== 'image/webp') {
    // The browser could not encode webp (it silently returns png), or threw.
    blob = blob ?? (await surface.encode('image/png', 1));
    return { blob, format: 'png', width: o.width, height: o.height, stats };
  }
  return { blob, format: 'webp', width: o.width, height: o.height, stats };
}

/** The thumbnail as a Blob. Blob.type says which format was produced. */
export async function renderThumbnail(doc: Doc, options: ThumbOpts = {}): Promise<Blob> {
  return (await renderThumbnailDetailed(doc, options)).blob;
}

// ---------------------------------------------------------------------------
// Queue — de-duplicated, serialised, failure-swallowing.
// ---------------------------------------------------------------------------

export interface QueueThumbOpts extends ThumbOpts {
  /** Replaces renderThumbnail. Used by tests. */
  render?: (doc: Doc, opts: ThumbOpts) => Promise<Blob>;
}

interface Job {
  doc: Doc;
  started: boolean;
  done: Promise<void>;
}

/** Jobs queued or running, by board. A second request for the same board joins the first. */
const jobs = new Map<BoardId, Job>();
/** Tail of the single render chain: renders never run concurrently. */
let chain: Promise<void> = Promise.resolve();

/**
 * Queue a thumbnail for `doc` and write it with fs.writeThumb.
 *
 * - De-duplicated: a board already queued or rendering returns that same
 *   promise, so the board is not rendered twice. While still waiting in the
 *   queue, the newest doc snapshot replaces the older one. Once rendering has
 *   started, the snapshot is fixed, and a later edit is picked up by the next
 *   call after this one completes (the caller checks shouldRegenerate).
 * - Serialised: at most one thumbnail renders at a time.
 * - Never rejects. A failed render or a failed write is logged with console.warn
 *   and swallowed, because a thumbnail is decoration.
 */
export function queueThumbnail(
  fs: Pick<BoardFs, 'writeThumb'>,
  doc: Doc,
  opts: QueueThumbOpts = {},
): Promise<void> {
  const id = doc.id;
  const existing = jobs.get(id);
  if (existing) {
    if (!existing.started) existing.doc = doc;
    return existing.done;
  }

  const { render = renderThumbnail, ...renderOpts } = opts;
  const job: Job = {
    doc,
    started: false,
    done: Promise.resolve(),
  };
  job.done = chain.then(async () => {
    job.started = true;
    try {
      const blob = await render(job.doc, renderOpts);
      await fs.writeThumb(id, blob);
    } catch (err) {
      console.warn(`[thumbs] could not write thumbnail for board ${id}; continuing without it.`, err);
    } finally {
      if (jobs.get(id) === job) jobs.delete(id);
    }
  });
  chain = job.done;
  jobs.set(id, job);
  return job.done;
}
