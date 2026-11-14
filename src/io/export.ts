/**
 * Export — PNG, SVG and board-file output.
 *
 * Everything decidable without a DOM is a pure exported function (scope
 * resolution, bounds, the scale/clamp plan, the SVG string, filenames), so it
 * is tested hard in node. Only the final rasterisation touches a canvas.
 *
 * Exporting never mutates the document and never touches the live renderer or
 * its canvases: PNG output goes through a backend `createOffscreen` surface.
 *
 * Precision: the PNG path reduces every shape against the export origin in
 * float64 before it reaches the (float32) canvas matrix, exactly as
 * render/renderer.ts does, and the SVG path emits coordinates relative to the
 * content's top-left. A board at x = 1e9 therefore exports as cleanly as one
 * at the origin.
 */

import type { AssetId, AssetRef, Doc, Page, PageId, Rect, Shape, ShapeId, ViewState } from '@/core/types';
import { shapeBounds } from '@/core/navigation';
import { drawBackground } from '@/render/background';
import { createCanvas2DBackend } from '@/render/backends/canvas2d';
import type { ColorResolver, Painter, RendererBackend } from '@/render/backends/types';
import { getShapeUtil, hasShapeUtil, type DrawContext } from '@/render/shapes';
import { setImageHrefResolver } from '@/render/shapes/image';
import { resolveWith } from '@/ui/theme';
import { serialiseBoard } from '@/io/format';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ExportScope =
  | { kind: 'board' }
  | { kind: 'selection'; ids: readonly ShapeId[] }
  | { kind: 'frame'; id: ShapeId };

export type ExportKind = 'png' | 'svg' | 'json';

export type ExportBackground =
  | { kind: 'transparent' }
  /** The theme's canvas colour (`t:surface`), optionally with the page grid. */
  | { kind: 'canvas'; grid?: boolean };

export type ExportErrorKind = 'empty' | 'no-page' | 'unsupported' | 'clipboard' | 'encode';

export class ExportError extends Error {
  readonly kind: ExportErrorKind;
  constructor(kind: ExportErrorKind, message: string) {
    super(message);
    this.name = 'ExportError';
    this.kind = kind;
  }
}

/** Theme colours: either a resolver (theme.resolve) or a `--t-*` lookup table. */
export type ExportTheme = ColorResolver | Record<string, string>;

export interface ExportCommon {
  doc: Doc;
  /** Defaults to the first page. */
  pageId?: PageId;
  scope: ExportScope;
  theme: ExportTheme;
  /** World units of margin around the content. Default 0. */
  padding?: number;
  background?: ExportBackground;
  /** Whether the dark theme is in force (affects grid ink strength). */
  dark?: boolean;
}

export interface ExportPngOpts extends ExportCommon {
  /** Pixels per world unit (1, 2, 4...). Default 1. Ignored when `width` is given. */
  scale?: number;
  /** Explicit output width in px; height follows the aspect ratio. */
  width?: number;
  /** Override the clamp ceiling (tests, hosts with tighter limits). */
  maxDimension?: number;
  /** Defaults to a fresh Canvas2D backend (offscreen only; never attached). */
  backend?: RendererBackend;
}

export interface AssetBytes {
  bytes: Uint8Array;
  /** e.g. `image/png`. Falls back to the asset's extension. */
  mime?: string;
}

export interface ExportSvgOpts extends ExportCommon {
  /** `embed` (default): base64 data URIs. `external`: relative file paths. */
  images?: 'embed' | 'external';
  /** Folder used for external references. Default `assets`. */
  assetDir?: string;
  /** Needed for `embed`; without it images fall back to external references. */
  loadAsset?: (id: AssetId) => Promise<AssetBytes | null>;
}

export interface ExportResult {
  blob: Blob;
  width: number;
  height: number;
  /** True when the output is smaller than requested because of the size guard. */
  clamped: boolean;
  /** What was asked for, before clamping. */
  requestedWidth: number;
  requestedHeight: number;
  /** Final pixels per world unit. */
  scale: number;
}

export interface SvgResult {
  svg: string;
  blob: Blob;
  width: number;
  height: number;
  /** Shapes that could not be emitted (no util, or toSvg threw). */
  skipped: number;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** Longest allowed side of an exported raster. Safe in Chromium/WebView2. */
export const MAX_EXPORT_DIMENSION = 16384;
/** Total pixel ceiling (2^27); stops a 16384 x 16384 (1 GiB) surface. */
export const MAX_EXPORT_PIXELS = 134_217_728;

// ---------------------------------------------------------------------------
// Pure: geometry
// ---------------------------------------------------------------------------

/** Axis-aligned bounds of a rotated box (rotation about its centre). */
export function rotatedBoxBounds(r: Rect, rotation: number): Rect {
  if (!rotation) return { x: r.x, y: r.y, w: r.w, h: r.h };
  const cos = Math.abs(Math.cos(rotation));
  const sin = Math.abs(Math.sin(rotation));
  const w = r.w * cos + r.h * sin;
  const h = r.w * sin + r.h * cos;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** World bounds of a shape, rotation-aware even when no util is registered. */
export function exportShapeBounds(shape: Shape): Rect {
  if (hasShapeUtil(shape.type)) return shapeBounds(shape);
  return rotatedBoxBounds(shape, shape.rotation);
}

export function unionRects(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}

/** Intersection, or null when the rects do not overlap. */
export function intersectRects(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.w, b.x + b.w);
  const t = Math.min(a.y + a.h, b.y + b.h);
  if (r < x || t < y) return null;
  return { x, y, w: r - x, h: t - y };
}

/**
 * Grow `r` by `padding` on every side and guarantee a non-zero size, so a lone
 * vertical line or empty text box never yields a 0px-wide image.
 */
export function padBounds(r: Rect, padding: number, minSize = 1): Rect {
  const p = Math.max(0, Number.isFinite(padding) ? padding : 0);
  let { x, y, w, h } = r;
  x -= p;
  y -= p;
  w += 2 * p;
  h += 2 * p;
  if (w < minSize) {
    x -= (minSize - w) / 2;
    w = minSize;
  }
  if (h < minSize) {
    y -= (minSize - h) / 2;
    h = minSize;
  }
  return { x, y, w, h };
}

// ---------------------------------------------------------------------------
// Pure: scope resolution
// ---------------------------------------------------------------------------

/** Depth-first z-order for a page: siblings by fractional index, parents first. */
export function orderedShapes(page: Page): Shape[] {
  const byParent = new Map<ShapeId | null, Shape[]>();
  const all = page.shapes;
  for (const s of Object.values(all)) {
    // A dangling parent id is treated as the page root rather than dropped.
    const key = s.parent !== null && all[s.parent] ? s.parent : null;
    let list = byParent.get(key);
    if (!list) byParent.set(key, (list = []));
    list.push(s);
  }
  const out: Shape[] = [];
  const seen = new Set<ShapeId>();
  const walk = (parent: ShapeId | null): void => {
    const kids = byParent.get(parent);
    if (!kids) return;
    kids.sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : a.id < b.id ? -1 : 1));
    for (const k of kids) {
      if (seen.has(k.id)) continue;
      seen.add(k.id);
      out.push(k);
      walk(k.id);
    }
  };
  walk(null);
  return out;
}

function ancestorsOf(shape: Shape, page: Page): Shape[] {
  const out: Shape[] = [];
  const seen = new Set<ShapeId>([shape.id]);
  let cur = shape.parent;
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const a: Shape | undefined = page.shapes[cur];
    if (!a) break;
    out.push(a);
    cur = a.parent;
  }
  return out;
}

/** World rects of every frame ancestor, outermost first (matches the renderer). */
export function frameClipChain(shape: Shape, page: Page): Rect[] {
  const chain: Rect[] = [];
  for (const a of ancestorsOf(shape, page)) {
    if (a.type === 'frame') chain.unshift({ x: a.x, y: a.y, w: a.w, h: a.h });
  }
  return chain;
}

export interface ResolvedScope {
  /** In z-order, hidden shapes removed, ready to draw. */
  shapes: Shape[];
  /** Unpadded content bounds in world units, or null when nothing exports. */
  bounds: Rect | null;
}

/**
 * Decide which shapes export and what area they cover.
 *
 * - Hidden shapes never export, nor do descendants of a hidden shape.
 * - Locked shapes export normally.
 * - Selecting a group or frame brings its descendants along.
 * - Frame scope frames exactly the frame's own box.
 * - Content inside a frame is clipped to it (as on screen), so bounds are
 *   intersected with the clip chain and fully clipped-away shapes are dropped.
 */
export function resolveScope(page: Page, scope: ExportScope): ResolvedScope {
  const ordered = orderedShapes(page);
  const hiddenIds = new Set<ShapeId>();
  for (const s of ordered) {
    if (s.hidden || (s.parent !== null && hiddenIds.has(s.parent))) hiddenIds.add(s.id);
  }

  let wanted: Set<ShapeId> | null = null;
  let frameBox: Rect | null = null;
  if (scope.kind === 'selection') {
    const sel = new Set<ShapeId>();
    for (const id of scope.ids) if (page.shapes[id]) sel.add(id);
    wanted = new Set<ShapeId>(sel);
    for (const s of ordered) {
      if (ancestorsOf(s, page).some((a) => sel.has(a.id))) wanted.add(s.id);
    }
  } else if (scope.kind === 'frame') {
    const frame = page.shapes[scope.id];
    if (!frame || frame.type !== 'frame' || hiddenIds.has(frame.id)) return { shapes: [], bounds: null };
    wanted = new Set<ShapeId>([frame.id]);
    for (const s of ordered) {
      if (ancestorsOf(s, page).some((a) => a.id === frame.id)) wanted.add(s.id);
    }
    frameBox = rotatedBoxBounds(frame, frame.rotation);
  }

  const shapes: Shape[] = [];
  let bounds: Rect | null = null;
  for (const s of ordered) {
    if (hiddenIds.has(s.id)) continue;
    if (wanted && !wanted.has(s.id)) continue;
    let b: Rect | null = exportShapeBounds(s);
    for (const clip of frameClipChain(s, page)) {
      b = b && intersectRects(b, clip);
    }
    if (!b) continue;
    shapes.push(s);
    bounds = bounds ? unionRects(bounds, b) : b;
  }
  if (shapes.length === 0) return { shapes: [], bounds: null };
  return { shapes, bounds: frameBox ?? bounds };
}

// ---------------------------------------------------------------------------
// Pure: size planning
// ---------------------------------------------------------------------------

export interface RasterPlan {
  width: number;
  height: number;
  /** Final device px per world unit. */
  scale: number;
  clamped: boolean;
  requestedWidth: number;
  requestedHeight: number;
}

/**
 * Turn "this much world at this scale/width" into a concrete pixel size and
 * decide whether it must be clamped. Never returns a dimension below 1px and
 * never returns anything over the ceilings; when it had to shrink, `clamped`
 * is true and the requested size is reported so the UI can say so.
 */
export function planRaster(
  world: { w: number; h: number },
  opts: { scale?: number; width?: number; maxDimension?: number; maxPixels?: number } = {}
): RasterPlan {
  const maxDim = Math.max(1, Math.floor(opts.maxDimension ?? MAX_EXPORT_DIMENSION));
  const maxPixels = opts.maxPixels ?? MAX_EXPORT_PIXELS;
  const ww = Math.max(world.w, 1e-9);
  const wh = Math.max(world.h, 1e-9);

  let scale: number;
  if (opts.width !== undefined && Number.isFinite(opts.width) && opts.width > 0) {
    scale = opts.width / ww;
  } else {
    scale = opts.scale !== undefined && Number.isFinite(opts.scale) && opts.scale > 0 ? opts.scale : 1;
  }

  const requestedWidth = Math.max(1, Math.round(ww * scale));
  const requestedHeight = Math.max(1, Math.round(wh * scale));

  let k = 1;
  const longest = Math.max(ww * scale, wh * scale);
  if (longest > maxDim) k = Math.min(k, maxDim / longest);
  const area = ww * scale * wh * scale;
  if (area > maxPixels) k = Math.min(k, Math.sqrt(maxPixels / area));

  scale *= k;
  const width = Math.min(maxDim, Math.max(1, Math.round(ww * scale)));
  const height = Math.min(maxDim, Math.max(1, Math.round(wh * scale)));
  const clamped = width < requestedWidth || height < requestedHeight;
  return { width, height, scale, clamped, requestedWidth, requestedHeight };
}

/**
 * A ViewState framing `bounds` exactly: origin in float64 world coordinates,
 * scale in px per world unit, dpr 1. Pair with {@link shapeTransform}.
 */
export function exportView(bounds: Rect, plan: Pick<RasterPlan, 'width' | 'height' | 'scale'>): ViewState {
  return {
    originX: bounds.x,
    originY: bounds.y,
    scale: plan.scale,
    vw: plan.width,
    vh: plan.height,
    dw: plan.width,
    dh: plan.height,
    dpr: 1,
    visible: { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h },
  };
}

/**
 * Painter transform for a shape: same maths as renderer.ts#setShapeTransform.
 * Reduction against the origin happens in float64; only the small results are
 * ever handed to the canvas. Rotation is about the box centre.
 */
export function shapeTransform(
  shape: Pick<Shape, 'x' | 'y' | 'w' | 'h' | 'rotation'>,
  view: Pick<ViewState, 'originX' | 'originY' | 'scale'>
): { tx: number; ty: number; rotation: number; scale: number } {
  const scale = view.scale;
  const rotation = shape.rotation;
  if (!rotation) {
    return { tx: (shape.x - view.originX) * scale, ty: (shape.y - view.originY) * scale, rotation: 0, scale };
  }
  const hw = shape.w / 2;
  const hh = shape.h / 2;
  const cx = (shape.x + hw - view.originX) * scale;
  const cy = (shape.y + hh - view.originY) * scale;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return {
    tx: cx - scale * (cos * hw - sin * hh),
    ty: cy - scale * (sin * hw + cos * hh),
    rotation,
    scale,
  };
}

// ---------------------------------------------------------------------------
// Pure: text / filename helpers
// ---------------------------------------------------------------------------

/** Characters that are not legal in XML 1.0 (control chars other than tab/LF/CR). */
// eslint-disable-next-line no-control-regex
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

export function stripInvalidXml(s: string): string {
  return s.replace(INVALID_XML, '');
}

/** Escape text or an attribute value for XML. */
export function escapeXml(s: string): string {
  return stripInvalidXml(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Make a string safe as a single Windows filename component (no extension). */
export function sanitiseFileName(name: string, fallback = 'Untitled'): string {
  let s = name
    .replace(/\s+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '')
    .trim()
    // Windows silently strips trailing dots and spaces.
    .replace(/[. ]+$/, '')
    .replace(/^\.+/, '')
    .trim();
  if (!s) s = fallback;
  if (WINDOWS_RESERVED.test(s)) s = `${s}_`;
  if (s.length > 120) s = s.slice(0, 120).replace(/[. ]+$/, '');
  return s;
}

const EXTENSIONS: Record<ExportKind, string> = { png: 'png', svg: 'svg', json: 'json' };

/**
 * `My Board.png`, `My Board (selection).png`, `My Board (Title slide).svg`.
 * `scope` may be a full scope object or just its kind; pass `frameName` for
 * frame scope.
 */
export function suggestFileName(
  doc: Pick<Doc, 'title'>,
  kind: ExportKind,
  scope: ExportScope | ExportScope['kind'] = 'board',
  frameName?: string
): string {
  const sk = typeof scope === 'string' ? scope : scope.kind;
  let suffix = '';
  if (sk === 'selection') suffix = 'selection';
  else if (sk === 'frame') suffix = sanitiseFileName(frameName ?? '', 'frame');
  const base = sanitiseFileName(doc.title, 'Untitled');
  const full = suffix ? `${base} (${suffix})` : base;
  return `${full}.${EXTENSIONS[kind]}`;
}

export function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'avif':
      return 'image/avif';
    case 'bmp':
      return 'image/bmp';
    default:
      return 'application/octet-stream';
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// ---------------------------------------------------------------------------
// Pure: SVG
// ---------------------------------------------------------------------------

export function toResolver(theme: ExportTheme): ColorResolver {
  return typeof theme === 'function' ? theme : (c) => resolveWith(theme, c);
}

const num = (n: number): string => String(Math.round(n * 1000) / 1000);

export interface BuildSvgParams {
  title: string;
  shapes: readonly Shape[];
  /** Padded bounds: the drawing area. */
  bounds: Rect;
  page: Page;
  resolve: ColorResolver;
  background?: ExportBackground;
  dark?: boolean;
}

/**
 * Build the SVG document string. Every coordinate is emitted relative to
 * `bounds` top-left (float64 subtraction here), so a board at 1e9 produces
 * small, exact numbers and a `0 0 w h` viewBox.
 */
export function buildSvg(params: BuildSvgParams): { svg: string; skipped: number } {
  const { title, shapes, bounds, page, resolve } = params;
  const ox = bounds.x;
  const oy = bounds.y;
  const W = bounds.w;
  const H = bounds.h;
  const bg = params.background ?? { kind: 'transparent' };

  const defs: string[] = [];
  const body: string[] = [];
  let skipped = 0;
  let clipN = 0;
  const clipIds = new Map<string, string>();

  if (bg.kind === 'canvas') {
    body.push(`<rect x="0" y="0" width="${num(W)}" height="${num(H)}" fill="${escapeXml(resolve('t:surface'))}"/>`);
    const grid = bg.grid ? gridPattern(page, bounds, resolve, !!params.dark) : null;
    if (grid) {
      defs.push(grid.def);
      body.push(`<rect x="0" y="0" width="${num(W)}" height="${num(H)}" fill="url(#${grid.id})"/>`);
    }
  }

  for (const s of shapes) {
    if (!hasShapeUtil(s.type)) {
      skipped++;
      continue;
    }
    let inner: string;
    try {
      inner = stripInvalidXml(getShapeUtil(s.type).toSvg(s as never, resolve));
    } catch {
      skipped++;
      continue;
    }
    if (!inner) continue; // groups and empty images draw nothing themselves

    const t = svgTransform(s, ox, oy);
    let el = `<g data-id="${escapeXml(s.id)}"${t ? ` transform="${t}"` : ''}>${inner}</g>`;

    // Frame ancestors clip their content; the outermost frame ends up outermost.
    const chain = frameClipChain(s, page);
    for (let i = chain.length - 1; i >= 0; i--) {
      const c = chain[i]!;
      const key = `${c.x},${c.y},${c.w},${c.h}`;
      let id = clipIds.get(key);
      if (!id) {
        id = `slate-clip-${++clipN}`;
        clipIds.set(key, id);
        defs.push(
          `<clipPath id="${id}"><rect x="${num(c.x - ox)}" y="${num(c.y - oy)}" width="${num(c.w)}" height="${num(c.h)}"/></clipPath>`
        );
      }
      el = `<g clip-path="url(#${id})">${el}</g>`;
    }
    body.push(el);
  }

  const svg =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${num(W)}" height="${num(H)}" viewBox="0 0 ${num(W)} ${num(H)}">\n` +
    `<title>${escapeXml(title)}</title>\n` +
    (defs.length ? `<defs>${defs.join('')}</defs>\n` : '') +
    body.join('\n') +
    `\n</svg>\n`;
  return { svg, skipped };
}

/** `translate(...) rotate(...) translate(...)`; rotation about the box centre. */
export function svgTransform(
  shape: Pick<Shape, 'x' | 'y' | 'w' | 'h' | 'rotation'>,
  ox: number,
  oy: number
): string {
  const x = shape.x - ox;
  const y = shape.y - oy;
  if (!shape.rotation) return x === 0 && y === 0 ? '' : `translate(${num(x)} ${num(y)})`;
  const deg = (shape.rotation * 180) / Math.PI;
  const hw = shape.w / 2;
  const hh = shape.h / 2;
  return `translate(${num(x + hw)} ${num(y + hh)}) rotate(${num(deg)}) translate(${num(-hw)} ${num(-hh)})`;
}

function gridPattern(
  page: Page,
  bounds: Rect,
  resolve: ColorResolver,
  dark: boolean
): { id: string; def: string } | null {
  const style = page.background;
  if (!style || style.kind === 'none' || style.kind === 'iso' || !(style.step > 0)) return null;
  let step = style.step;
  // Keep the tile count sane: coarsen by decades until at most ~2000 per axis.
  while (Math.max(bounds.w, bounds.h) / step > 2000) step *= 10;
  const ink = escapeXml(resolve('t:grid'));
  const opacity = num((dark ? 0.5 : 0.42) * Math.min(1, Math.max(0, style.contrast)));
  // Pattern phase so lines land on world multiples of `step`.
  const mod = (a: number): number => ((a % step) + step) % step;
  const px = mod(-bounds.x);
  const py = mod(-bounds.y);
  let mark: string;
  if (style.kind === 'dots') {
    mark = `<circle cx="0" cy="0" r="${num(Math.max(step * 0.04, 0.5))}" fill="${ink}" fill-opacity="${opacity}"/>`;
  } else if (style.kind === 'lines') {
    mark = `<path d="M0 0H${num(step)}" stroke="${ink}" stroke-opacity="${opacity}" stroke-width="1"/>`;
  } else {
    mark = `<path d="M0 0H${num(step)}M0 0V${num(step)}" fill="none" stroke="${ink}" stroke-opacity="${opacity}" stroke-width="1"/>`;
  }
  const id = 'slate-grid';
  return {
    id,
    def: `<pattern id="${id}" x="${num(px)}" y="${num(py)}" width="${num(step)}" height="${num(step)}" patternUnits="userSpaceOnUse">${mark}</pattern>`,
  };
}

// ---------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------

interface Prepared {
  page: Page;
  shapes: Shape[];
  /** Padded drawing area. */
  area: Rect;
  resolve: ColorResolver;
}

function prepare(opts: ExportCommon): Prepared {
  const page = opts.pageId ? opts.doc.pages.find((p) => p.id === opts.pageId) : opts.doc.pages[0];
  if (!page) throw new ExportError('no-page', 'This board has no page to export.');
  const { shapes, bounds } = resolveScope(page, opts.scope);
  if (!bounds || shapes.length === 0) {
    const msg =
      opts.scope.kind === 'selection'
        ? 'Nothing is selected to export.'
        : opts.scope.kind === 'frame'
          ? 'That frame is empty or no longer exists.'
          : 'The board is empty, so there is nothing to export.';
    throw new ExportError('empty', msg);
  }
  return { page, shapes, area: padBounds(bounds, opts.padding ?? 0), resolve: toResolver(opts.theme) };
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

export async function exportPng(opts: ExportPngOpts): Promise<ExportResult> {
  const { page, shapes, area, resolve } = prepare(opts);
  const plan = planRaster(area, { scale: opts.scale, width: opts.width, maxDimension: opts.maxDimension });

  const backend = opts.backend ?? createCanvas2DBackend();
  const off = backend.createOffscreen(plan.width, plan.height);
  if (!off) throw new ExportError('unsupported', 'This environment cannot create an offscreen canvas to export a PNG.');

  const view = exportView(area, plan);
  const p = off.painter;
  const bg = opts.background ?? { kind: 'transparent' };

  if (bg.kind === 'canvas') {
    p.setTransform(0, 0, 0, 1);
    p.beginPath();
    p.rect(0, 0, plan.width, plan.height);
    p.fill(resolve('t:surface'));
    if (bg.grid) drawBackground(page.background, p, { view, resolve, dark: !!opts.dark });
  }

  const ctx: DrawContext = { view, resolve, onScreenPx: 0, selected: false, now: 0 };
  for (const shape of shapes) drawExportShape(p, shape, page, view, ctx);

  const bitmap = off.commit();
  const blob = await bitmapToPngBlob(bitmap, plan.width, plan.height);
  bitmap.close?.();
  return {
    blob,
    width: plan.width,
    height: plan.height,
    clamped: plan.clamped,
    requestedWidth: plan.requestedWidth,
    requestedHeight: plan.requestedHeight,
    scale: plan.scale,
  };
}

function drawExportShape(p: Painter, shape: Shape, page: Page, view: ViewState, ctx: DrawContext): void {
  if (!hasShapeUtil(shape.type)) return;
  const util = getShapeUtil(shape.type);
  p.save();
  try {
    for (const c of frameClipChain(shape, page)) {
      p.setTransform(0, 0, 0, 1);
      p.beginPath();
      p.rect((c.x - view.originX) * view.scale, (c.y - view.originY) * view.scale, c.w * view.scale, c.h * view.scale);
      p.clip();
    }
    const t = shapeTransform(shape, view);
    p.setTransform(t.tx, t.ty, t.rotation, t.scale);
    ctx.onScreenPx = shape.h * view.scale;
    util.draw(shape as never, p, ctx);
  } finally {
    p.restore();
  }
}

async function bitmapToPngBlob(bitmap: ImageBitmap, w: number, h: number): Promise<Blob> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    const g = c.getContext('2d');
    if (g) {
      g.drawImage(bitmap, 0, 0);
      return c.convertToBlob({ type: 'image/png' });
    }
  }
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    if (g) {
      g.drawImage(bitmap, 0, 0);
      return new Promise<Blob>((resolve, reject) =>
        c.toBlob(
          (b) => (b ? resolve(b) : reject(new ExportError('encode', 'The browser could not encode the PNG.'))),
          'image/png'
        )
      );
    }
  }
  throw new ExportError('unsupported', 'No canvas is available to encode a PNG.');
}

// ---------------------------------------------------------------------------
// SVG
// ---------------------------------------------------------------------------

export async function exportSvg(opts: ExportSvgOpts): Promise<SvgResult> {
  const { page, shapes, area, resolve } = prepare(opts);
  const mode = opts.images ?? 'embed';
  const dir = (opts.assetDir ?? 'assets').replace(/\/+$/, '');
  const assetsById = new Map<AssetId, AssetRef>(opts.doc.assets.map((a) => [a.id, a]));
  const externalHref = (id: AssetId): string => {
    const a = assetsById.get(id);
    return `${dir}/${id}${a ? `.${a.ext}` : ''}`;
  };

  // Bytes are fetched up front: ShapeUtil.toSvg is synchronous.
  const embedded = new Map<AssetId, string>();
  if (mode === 'embed' && opts.loadAsset) {
    const load = opts.loadAsset;
    const ids = new Set<AssetId>();
    for (const s of shapes) if (s.type === 'image' && s.asset) ids.add(s.asset);
    await Promise.all(
      [...ids].map(async (id) => {
        try {
          const got = await load(id);
          if (!got) return;
          const mime = got.mime ?? mimeForExt(assetsById.get(id)?.ext ?? '');
          embedded.set(id, `data:${mime};base64,${bytesToBase64(got.bytes)}`);
        } catch {
          /* falls back to an external reference */
        }
      })
    );
  }

  // The resolver is module-global in render/shapes/image.ts and has no getter,
  // so after the (synchronous) build we put back its default.
  setImageHrefResolver((id) => embedded.get(id) ?? externalHref(id));
  let built: { svg: string; skipped: number };
  try {
    built = buildSvg({
      title: opts.doc.title,
      shapes,
      bounds: area,
      page,
      resolve,
      background: opts.background,
      dark: opts.dark,
    });
  } finally {
    setImageHrefResolver((id) => `assets/${id}`);
  }
  return {
    svg: built.svg,
    blob: new Blob([built.svg], { type: 'image/svg+xml' }),
    width: area.w,
    height: area.h,
    skipped: built.skipped,
  };
}

// ---------------------------------------------------------------------------
// JSON + clipboard
// ---------------------------------------------------------------------------

/** The board file itself. Serialisation is io/format.ts's job, not ours. */
export function exportJson(doc: Doc): Blob {
  return new Blob([serialiseBoard(doc)], { type: 'application/json' });
}

/** Copy a PNG via the async Clipboard API; throws a clear ExportError if it cannot. */
export async function copyPngToClipboard(blob: Blob): Promise<void> {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const Item = (globalThis as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem;
  if (!nav?.clipboard || typeof nav.clipboard.write !== 'function' || !Item) {
    const insecure = typeof isSecureContext !== 'undefined' && !isSecureContext;
    throw new ExportError(
      'clipboard',
      insecure
        ? 'Copying images needs a secure (HTTPS or localhost) context. Use Save as PNG instead.'
        : 'This browser does not support copying images to the clipboard. Use Save as PNG instead.'
    );
  }
  try {
    const png = blob.type === 'image/png' ? blob : blob.slice(0, blob.size, 'image/png');
    await nav.clipboard.write([new Item({ 'image/png': png })]);
  } catch (err) {
    const denied = err instanceof Error && err.name === 'NotAllowedError';
    throw new ExportError(
      'clipboard',
      denied
        ? 'The browser blocked access to the clipboard. Allow clipboard access, or use Save as PNG.'
        : `Could not copy the image to the clipboard: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
