/**
 * Canvas 2D renderer backend.
 *
 * Implements RendererBackend + Painter from ./types.ts. Read the PRECISION
 * CONTRACT at the top of that file first — this file does not re-derive
 * anything about float64 reduction; it just turns already-reduced numbers into
 * `CanvasRenderingContext2D` calls.
 *
 * Three stacked <canvas data-layer="static|active|overlay"> elements live
 * inside the host (styled by .canvas-host in styles/app.css). Each layer gets
 * exactly one Painter, created once in attach() and reused for the life of the
 * backend — begin() just resets the transform and clears the pixels, it never
 * allocates a new Painter. CachedPath compilation and text measurement are
 * memoised and shared across all three layers (and any offscreen painters)
 * since neither depends on which layer is being drawn.
 */

import type {
  BlendMode,
  CachedPath,
  FillRule,
  Layer,
  Painter,
  PathSink,
  RendererBackend,
  StrokeOpts,
  TextMetricsResult,
  TextRun,
} from '@/render/backends/types';
import type { FontFamily, Rect } from '@/core/types';

/**
 * The slice of CanvasRenderingContext2D / OffscreenCanvasRenderingContext2D we
 * actually use. Both DOM types implement the same Canvas2D mixins for every
 * member listed here, so a single alias lets createPainter() serve both an
 * on-screen <canvas> context and an OffscreenCanvas context without a union
 * type forcing awkward overload resolution at every call site.
 */
type Ctx2D = CanvasRenderingContext2D;

const LAYERS: readonly Layer[] = ['static', 'active', 'overlay'];

/** No shape is ever actually 1e5+ CSS px on screen, so this is a safe "unset". */
const EMPTY_DASH: readonly number[] = [];

/** Crude, deliberately simple bound on the text-metrics memo table. */
const TEXT_CACHE_LIMIT = 4000;

const FONT_STACKS: Record<FontFamily, string> = {
  sans: '"Inter", system-ui, -apple-system, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  mono: '"JetBrains Mono", ui-monospace, "Cascadia Code", monospace',
  hand: '"Caveat", "Segoe Print", cursive',
};

function cssFont(run: TextRun): string {
  const style = run.italic ? 'italic ' : '';
  const weight = run.bold ? 'bold ' : '';
  return `${style}${weight}${run.size}px ${FONT_STACKS[run.font]}`;
}

/**
 * Included in the memo key in addition to the (text, font, size, bold, italic,
 * maxWidth) tuple the task spec calls out: `h` is derived from `lineHeight`
 * too (h = lines.length * size * lineHeight), so leaving it out of the key
 * would serve a stale height if the same text/font/size/maxWidth combination
 * is ever measured again with a different line-height.
 */
function textKey(run: TextRun): string {
  return (
    run.text +
    '\u0000' +
    run.font +
    '\u0000' +
    run.size +
    '\u0000' +
    (run.bold ? 1 : 0) +
    '\u0000' +
    (run.italic ? 1 : 0) +
    '\u0000' +
    (run.maxWidth ?? 'null') +
    '\u0000' +
    run.lineHeight
  );
}

function measureTextImpl(ctx: Ctx2D, run: TextRun): TextMetricsResult {
  ctx.font = cssFont(run);
  const lineHeightPx = run.size * run.lineHeight;

  if (run.maxWidth == null) {
    const lines = run.text.split('\n');
    let w = 0;
    for (const line of lines) w = Math.max(w, ctx.measureText(line).width);
    return { w, h: lines.length * lineHeightPx, lines, lineHeight: lineHeightPx };
  }

  const maxW = run.maxWidth;
  const outLines: string[] = [];
  for (const paragraph of run.text.split('\n')) {
    const words = paragraph.split(' ');
    let current = '';
    for (const word of words) {
      const trial = current ? current + ' ' + word : word;
      if (current && ctx.measureText(trial).width > maxW) {
        outLines.push(current);
        current = word;
      } else {
        current = trial;
      }
    }
    outLines.push(current);
  }
  let w = 0;
  for (const line of outLines) w = Math.max(w, ctx.measureText(line).width);
  return { w, h: outLines.length * lineHeightPx, lines: outLines, lineHeight: lineHeightPx };
}

/**
 * Rounded rect via arcTo rather than the newer `roundRect` primitive, so the
 * exact same code works for a live CanvasRenderingContext2D path AND a Path2D
 * being built for a CachedPath, with no dependency on roundRect's presence.
 */
interface ArcToTarget {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, r: number): void;
  closePath(): void;
}

function manualRoundRect(t: ArcToTarget, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  t.moveTo(x + rr, y);
  t.lineTo(x + w - rr, y);
  t.arcTo(x + w, y, x + w, y + rr, rr);
  t.lineTo(x + w, y + h - rr);
  t.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  t.lineTo(x + rr, y + h);
  t.arcTo(x, y + h, x, y + h - rr, rr);
  t.lineTo(x, y + rr);
  t.arcTo(x, y, x + rr, y, rr);
  t.closePath();
}

function applyStroke(ctx: Ctx2D, opts: StrokeOpts): void {
  ctx.lineWidth = opts.width;
  ctx.lineCap = opts.cap ?? 'butt';
  ctx.lineJoin = opts.join ?? 'miter';
  ctx.setLineDash((opts.dash ?? EMPTY_DASH) as number[]);
}

interface CompiledPath {
  version: number;
  p2d: Path2D;
}

function makePathSink(p2d: Path2D): PathSink {
  return {
    beginPath: () => {
      /* Path2D starts empty; nothing to reset. */
    },
    moveTo: (x, y) => p2d.moveTo(x, y),
    lineTo: (x, y) => p2d.lineTo(x, y),
    quadTo: (cx, cy, x, y) => p2d.quadraticCurveTo(cx, cy, x, y),
    cubicTo: (c1x, c1y, c2x, c2y, x, y) => p2d.bezierCurveTo(c1x, c1y, c2x, c2y, x, y),
    arc: (cx, cy, r, a0, a1, ccw) => p2d.arc(cx, cy, r, a0, a1, ccw),
    rect: (x, y, w, h) => p2d.rect(x, y, w, h),
    roundRect: (x, y, w, h, r) => manualRoundRect(p2d, x, y, w, h, r),
    ellipse: (cx, cy, rx, ry) => p2d.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2),
    closePath: () => p2d.closePath(),
  };
}

function getCompiledPath(path: CachedPath, cache: WeakMap<CachedPath, CompiledPath>): Path2D {
  const hit = cache.get(path);
  if (hit && hit.version === path.version) return hit.p2d;
  const p2d = new Path2D();
  path.build(makePathSink(p2d));
  cache.set(path, { version: path.version, p2d });
  return p2d;
}

/**
 * Build one Painter bound to `ctx`. `pathCache` and `textCache` are shared
 * across every Painter the backend creates (the three layers, plus any
 * offscreen tile painters) since compiled geometry and measured text don't
 * depend on which canvas they end up drawn to.
 */
function createPainter(
  ctx: Ctx2D,
  pathCache: WeakMap<CachedPath, CompiledPath>,
  textCache: Map<string, TextMetricsResult>,
): Painter {
  function measureTextCached(run: TextRun): TextMetricsResult {
    const key = textKey(run);
    const hit = textCache.get(key);
    if (hit) return hit;
    const result = measureTextImpl(ctx, run);
    if (textCache.size >= TEXT_CACHE_LIMIT) textCache.clear();
    textCache.set(key, result);
    return result;
  }

  return {
    save: () => ctx.save(),
    restore: () => ctx.restore(),

    setTransform: (tx, ty, rotation, scale) => {
      if (rotation === 0) {
        ctx.setTransform(scale, 0, 0, scale, tx, ty);
        return;
      }
      const cos = Math.cos(rotation);
      const sin = Math.sin(rotation);
      ctx.setTransform(cos * scale, sin * scale, -sin * scale, cos * scale, tx, ty);
    },
    setAlpha: (a) => {
      ctx.globalAlpha = a;
    },
    setBlend: (mode: BlendMode) => {
      ctx.globalCompositeOperation = mode === 'multiply' ? 'multiply' : 'source-over';
    },

    beginPath: () => ctx.beginPath(),
    moveTo: (x, y) => ctx.moveTo(x, y),
    lineTo: (x, y) => ctx.lineTo(x, y),
    quadTo: (cx, cy, x, y) => ctx.quadraticCurveTo(cx, cy, x, y),
    cubicTo: (c1x, c1y, c2x, c2y, x, y) => ctx.bezierCurveTo(c1x, c1y, c2x, c2y, x, y),
    arc: (cx, cy, r, a0, a1, ccw) => ctx.arc(cx, cy, r, a0, a1, ccw),
    rect: (x, y, w, h) => ctx.rect(x, y, w, h),
    roundRect: (x, y, w, h, r) => manualRoundRect(ctx, x, y, w, h, r),
    ellipse: (cx, cy, rx, ry) => ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2),
    closePath: () => ctx.closePath(),

    fill: (color: string, rule?: FillRule) => {
      ctx.fillStyle = color;
      ctx.fill(rule ?? 'nonzero');
    },
    stroke: (color: string, opts: StrokeOpts) => {
      applyStroke(ctx, opts);
      ctx.strokeStyle = color;
      ctx.stroke();
    },
    clip: (rule?: FillRule) => ctx.clip(rule ?? 'nonzero'),

    fillCached: (path: CachedPath, color: string, rule?: FillRule) => {
      const p2d = getCompiledPath(path, pathCache);
      ctx.fillStyle = color;
      ctx.fill(p2d, rule ?? 'nonzero');
    },
    strokeCached: (path: CachedPath, color: string, opts: StrokeOpts) => {
      const p2d = getCompiledPath(path, pathCache);
      applyStroke(ctx, opts);
      ctx.strokeStyle = color;
      ctx.stroke(p2d);
    },

    measureText: (run: TextRun) => measureTextCached(run),
    drawText: (run: TextRun, x: number, y: number, color: string) => {
      const metrics = measureTextCached(run);
      ctx.font = cssFont(run);
      ctx.fillStyle = color;
      ctx.textAlign = run.align;
      ctx.textBaseline = 'top';
      for (let i = 0; i < metrics.lines.length; i++) {
        ctx.fillText(metrics.lines[i]!, x, y + i * metrics.lineHeight);
      }
    },

    drawImage: (img: ImageBitmap, dst: Rect, src?: Rect) => {
      if (src) {
        ctx.drawImage(img, src.x, src.y, src.w, src.h, dst.x, dst.y, dst.w, dst.h);
      } else {
        ctx.drawImage(img, dst.x, dst.y, dst.w, dst.h);
      }
    },
  };
}

export function createCanvas2DBackend(): RendererBackend {
  const canvases = new Map<Layer, HTMLCanvasElement>();
  const contexts = new Map<Layer, Ctx2D>();
  const painters = new Map<Layer, Painter>();

  // Shared across every Painter this backend ever creates, including
  // offscreen tile painters — compiled Path2Ds and measured text don't care
  // which canvas they're destined for.
  const pathCache = new WeakMap<CachedPath, CompiledPath>();
  const textCache = new Map<string, TextMetricsResult>();

  let host: HTMLElement | null = null;

  return {
    kind: 'canvas2d',

    attach(h: HTMLElement): void {
      host = h;
      for (const layer of LAYERS) {
        const canvas = document.createElement('canvas');
        canvas.dataset.layer = layer;
        host.appendChild(canvas);
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error(`2d context unavailable for layer "${layer}"`);
        canvases.set(layer, canvas);
        contexts.set(layer, ctx);
        painters.set(layer, createPainter(ctx, pathCache, textCache));
      }
    },

    resize(vw: number, vh: number, dpr: number): void {
      const pw = Math.max(1, Math.round(vw * dpr));
      const ph = Math.max(1, Math.round(vh * dpr));
      for (const canvas of canvases.values()) {
        // Setting .width/.height clears the backing store even when assigned
        // the same value in some engines, so skip when nothing changed.
        if (canvas.width !== pw) canvas.width = pw;
        if (canvas.height !== ph) canvas.height = ph;
      }
    },

    begin(layer: Layer): Painter {
      const ctx = contexts.get(layer);
      const painter = painters.get(layer);
      if (!ctx || !painter) throw new Error(`layer "${layer}" not attached`);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      return painter;
    },

    end(): void {
      // Canvas2D has no explicit flush; begin()/end() bracket a layer's frame
      // purely so a future WebGL2 backend (or a batching Canvas2D one) has
      // somewhere to put that logic without changing the Renderer contract.
    },

    createOffscreen(w: number, h: number): { painter: Painter; commit(): ImageBitmap } | null {
      if (typeof OffscreenCanvas === 'undefined') return null;
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      // OffscreenCanvasRenderingContext2D implements the same Canvas2D mixins
      // (CanvasPath, CanvasText, CanvasTransform, ...) we use here; the cast
      // avoids forcing every call site above into a union-typed signature.
      const painter = createPainter(ctx as unknown as Ctx2D, pathCache, textCache);
      return { painter, commit: () => canvas.transferToImageBitmap() };
    },

    blit(layer: Layer, img: ImageBitmap, dst: Rect): void {
      const ctx = contexts.get(layer);
      if (!ctx) return;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(img, dst.x, dst.y, dst.w, dst.h);
      ctx.restore();
    },

    dispose(): void {
      for (const canvas of canvases.values()) canvas.remove();
      canvases.clear();
      contexts.clear();
      painters.clear();
      host = null;
    },
  };
}
