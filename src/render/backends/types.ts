/**
 * Renderer backend contract.
 *
 * FROZEN. Report needed changes to the director rather than editing.
 *
 * Why this exists: Canvas 2D ships first (Skia GPU-rasterises it in WebView2 and
 * gets text, dashes and ink right for free). If the 20k-shape stress test misses
 * 60fps, a WebGL2 backend implements these same two interfaces and drops in
 * without tools, tidy or UI knowing anything changed.
 *
 * PRECISION CONTRACT — read this before writing a backend or a shape.
 * -------------------------------------------------------------------
 * Canvas2D matrices are float32. World coords are float64 and unbounded. So a
 * backend NEVER receives absolute world coordinates.
 *
 * The renderer sets up, per shape, a transform built from numbers it reduced in
 * float64 first:
 *
 *     relX = (shape.x - view.originX) * view.scale   // small, viewport-ish
 *     painter.setTransform(relX, relY, rotation, view.scale)
 *
 * Shape draw code then works purely in LOCAL units: (0,0) to (w,h). It must not
 * reference shape.x / shape.y at all.
 *
 * Edge case, documented so it is not rediscovered the hard way: when
 * `view.scale * shape.w` exceeds ~1e5 the shape is far larger than the viewport
 * and float32 error inside the painter becomes visible (~64px of jitter at 1e9).
 * The renderer handles this by clipping such shapes against the viewport in
 * float64 before drawing them — see renderer.ts#drawHugeShape. Shape utils do
 * not need to care, but must not assume local coords stay small.
 */

import type { Color, FontFamily, Rect, ViewState } from '@/core/types';

export type LineCap = 'butt' | 'round' | 'square';
export type LineJoin = 'miter' | 'round' | 'bevel';
export type BlendMode = 'normal' | 'multiply';
export type FillRule = 'nonzero' | 'evenodd';

/** Which of the three stacked canvases a draw call targets. */
export type Layer = 'static' | 'active' | 'overlay';

export interface StrokeOpts {
  /** In local units; the painter scales it. */
  width: number;
  cap?: LineCap;
  join?: LineJoin;
  /** Local units, pre-scale. Null for a solid line. */
  dash?: number[] | null;
}

export interface TextRun {
  text: string;
  font: FontFamily;
  size: number;
  bold: boolean;
  italic: boolean;
  align: 'left' | 'center' | 'right';
  /** Wrap width in local units; null disables wrapping. */
  maxWidth: number | null;
  lineHeight: number;
}

export interface TextMetricsResult {
  w: number;
  h: number;
  lines: string[];
  lineHeight: number;
}

/**
 * The drawing API available to shape utils. Deliberately small: everything here
 * is cheap to implement on both Canvas2D and a tessellating GPU backend.
 *
 * All coordinates are LOCAL units (see the precision contract above).
 */
export interface Painter {
  // -- state -------------------------------------------------------------
  save(): void;
  restore(): void;
  /**
   * Replace the current transform. (tx, ty) are already camera-relative device
   * px; `scale` is device px per local unit; `rotation` is radians.
   */
  setTransform(tx: number, ty: number, rotation: number, scale: number): void;
  setAlpha(a: number): void;
  setBlend(mode: BlendMode): void;

  // -- paths -------------------------------------------------------------
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadTo(cx: number, cy: number, x: number, y: number): void;
  cubicTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void;
  arc(cx: number, cy: number, r: number, a0: number, a1: number, ccw?: boolean): void;
  rect(x: number, y: number, w: number, h: number): void;
  roundRect(x: number, y: number, w: number, h: number, r: number): void;
  ellipse(cx: number, cy: number, rx: number, ry: number): void;
  closePath(): void;

  fill(color: string, rule?: FillRule): void;
  stroke(color: string, opts: StrokeOpts): void;
  /** Intersect the clip region with the current path. */
  clip(rule?: FillRule): void;

  /**
   * Draw a pre-built path. Backends may cache by identity, so callers should
   * reuse the same object while the geometry is unchanged — this is how ink
   * strokes stay cheap.
   */
  fillCached(path: CachedPath, color: string, rule?: FillRule): void;
  strokeCached(path: CachedPath, color: string, opts: StrokeOpts): void;

  // -- text --------------------------------------------------------------
  measureText(run: TextRun): TextMetricsResult;
  drawText(run: TextRun, x: number, y: number, color: string): void;

  // -- images ------------------------------------------------------------
  drawImage(img: ImageBitmap, dst: Rect, src?: Rect): void;
}

/**
 * An opaque, backend-built path. Build via Painter-independent commands and let
 * the backend compile it once. `version` is bumped by the owner when the
 * geometry changes so backends know to re-compile.
 */
export interface CachedPath {
  readonly id: string;
  version: number;
  /** Replayed by the backend on first use and after a version bump. */
  build(p: PathSink): void;
}

/** The subset of Painter that path building needs. */
export type PathSink = Pick<
  Painter,
  'beginPath' | 'moveTo' | 'lineTo' | 'quadTo' | 'cubicTo' | 'arc' | 'rect' | 'roundRect' | 'ellipse' | 'closePath'
>;

/** Resolves palette tokens to concrete CSS colours for the active theme. */
export type ColorResolver = (c: Color) => string;

export interface RendererBackend {
  readonly kind: 'canvas2d' | 'webgl2';

  /** Create the layer canvases inside `host` and size them. */
  attach(host: HTMLElement): void;
  resize(vw: number, vh: number, dpr: number): void;

  /** Clear `layer` and return a painter positioned for this frame. */
  begin(layer: Layer, view: ViewState): Painter;
  /** Flush `layer`. Must be called once per begin(). */
  end(layer: Layer): void;

  /** The offscreen surface the tile cache rasterises into, if supported. */
  createOffscreen(w: number, h: number): { painter: Painter; commit(): ImageBitmap } | null;
  /** Blit a finished tile. `dst` is in device px on the given layer. */
  blit(layer: Layer, img: ImageBitmap, dst: Rect): void;

  dispose(): void;
}
