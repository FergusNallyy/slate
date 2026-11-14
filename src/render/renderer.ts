/**
 * Renderer — the rAF loop, layer orchestration and culling.
 *
 * Three stacked canvases, because dragging one shape must not re-rasterise the
 * other 20,000:
 *   static  — committed shapes. Redrawn only when the doc or camera changes.
 *             Backed by the tile cache once that lands (Wave 5).
 *   active  — shapes mid-gesture, plus the shape being drawn right now.
 *   overlay — selection box, handles, snap guides, laser, cursors. Cheap.
 *
 * Hot-path rules, which the 20k-shape stress test will hold you to:
 *   - No allocation inside render(). The cull buffer, the visible-id set, the
 *     z-ordered shape cache and the shared DrawContext are all created once
 *     and mutated in place every frame.
 *   - One setTransform per shape, computed from float64-reduced values.
 *   - Shapes smaller than ~0.4 device px are skipped; below ~1.5 device px
 *     they draw as a cheap filled proxy rect instead of the real geometry.
 *   - See backends/types.ts for the precision contract and the huge-shape case
 *     (handled below by drawHugeShape).
 *
 * Idle cost: the rAF loop does not self-perpetuate. invalidate() (and
 * setActive/setPreview/setOverlayPainter, which call it) is what schedules the
 * next frame; a clean renderer holds zero pending `requestAnimationFrame`
 * calls, so idle really does cost ~0 CPU.
 */

import type { Rect, Shape, ShapeId, ViewState } from '@/core/types';
import type { ColorResolver, Layer, Painter, RendererBackend } from '@/render/backends/types';
import type { Store } from '@/core/store';
import { toView } from '@/core/camera';
import { drawBackground } from '@/render/background';
import { getShapeUtil, hasShapeUtil, type DrawContext } from '@/render/shapes';

export interface RendererOpts {
  host: HTMLElement;
  store: Store;
  backend: RendererBackend;
  resolve: ColorResolver;
  /**
   * Whether the dark theme is in force. A getter, not a boolean, because the
   * theme can change under a long-lived renderer and the background needs the
   * live value (dark surfaces need less ink to read than light ones).
   */
  isDark?: () => boolean;
}

export interface RenderStats {
  fps: number;
  frameMs: number;
  /** Shapes that survived culling this frame. */
  visible: number;
  total: number;
  /** Tiles blitted vs redrawn, once the tile cache is in. */
  tilesBlitted: number;
  tilesDrawn: number;
}

export interface Renderer {
  /** Request a redraw of the given layers before the next frame. */
  invalidate(layer?: Layer | 'all'): void;
  /** Invalidate only the static content overlapping `area` (world coords). */
  invalidateArea(area: Rect): void;

  /** Shapes drawn on the `active` layer instead of `static` this frame. */
  setActive(ids: readonly ShapeId[]): void;
  /**
   * The current selection, surfaced to shape utils as DrawContext.selected.
   * Separate from setActive: a shape can be selected without being mid-drag,
   * and dragged (e.g. by a tool) without being selected.
   */
  setSelected(ids: readonly ShapeId[]): void;
  /**
   * Shapes drawn faded, to preview a pending destructive action — chiefly the
   * eraser showing what a drag is about to delete. setActive alone does NOT do
   * this: it only moves a shape to another layer, drawn identically, so a
   * preview built on it is invisible.
   */
  setGhosted(ids: readonly ShapeId[]): void;
  /** Transient shapes not yet in the store (the stroke currently being drawn). */
  setPreview(shapes: readonly Shape[]): void;
  /** Draw callback for the overlay layer, invoked after shapes each frame. */
  setOverlayPainter(fn: OverlayPainter | null): void;

  resize(vw: number, vh: number, dpr: number): void;
  readonly view: ViewState;
  readonly stats: RenderStats;

  start(): void;
  stop(): void;
  dispose(): void;
}

export type OverlayPainter = (p: import('@/render/backends/types').Painter, view: ViewState) => void;

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Below this on-screen size (CSS px) a shape is skipped entirely. */
const LOD_SKIP_PX = 0.4;
/** Below this on-screen size (CSS px) a shape draws as a flat proxy rect. */
const LOD_PROXY_PX = 1.5;
/**
 * Past this, `view.scale * shape.w` (or `.h`) puts the shape's far edge so far
 * outside the viewport, in device px, that Canvas2D's float32 CTM starts
 * visibly mangling it — see the PRECISION CONTRACT in backends/types.ts.
 */
const HUGE_SCALE_THRESHOLD = 1e5;

const FALLBACK_COLOR = '#888888';
/** Opacity for shapes a pending destructive action will remove. */
const GHOST_ALPHA = 0.25;

const EMPTY_CLIPS: Rect[] = [];

const warnedTypes = new Set<string>();
function warnMissingUtil(type: string): void {
  if (warnedTypes.has(type)) return;
  warnedTypes.add(type);
  console.warn(
    `[renderer] No ShapeUtil registered for "${type}" — drawing a placeholder box. ` +
      'Call registerAllShapeUtils() from render/shapes/register.ts before the first frame.'
  );
}
const FPS_WINDOW = 60;

// ---------------------------------------------------------------------------
// Shape transform — the precision-critical part
// ---------------------------------------------------------------------------

/**
 * Place `painter`'s transform so that LOCAL (0,0)..(w,h) draws the shape's
 * unrotated box, rotated by `shape.rotation` about the box's CENTRE.
 *
 * core/types.ts is explicit that ShapeBase.rotation is "about the centre of
 * (x,y,w,h)", and every ShapeUtil's bounds()/hitTest() will be built on that.
 * Painter.setTransform(tx,ty,rotation,scale), though, rotates about LOCAL
 * (0,0) — the shape's top-left corner, not its centre. So this function
 * solves for the (tx,ty) that makes "rotate about (0,0) in the painter" equal
 * "rotate about the centre" in world terms:
 *
 *   tx,ty = deviceCentre - scale * Rot(rotation) * (w/2, h/2)
 *
 * All the inputs to that subtraction are reduced against the camera origin in
 * float64 first (per the precision contract) — only the final small tx/ty and
 * the rotation/scale numbers ever reach the (float32) canvas matrix.
 */
function setShapeTransform(p: Painter, shape: Shape, view: ViewState): void {
  const scale = view.scale;
  const rotation = shape.rotation;

  if (rotation === 0) {
    // Common case: skip the trig entirely, both for speed and to avoid any
    // needless rounding.
    const tx = (shape.x - view.originX) * scale;
    const ty = (shape.y - view.originY) * scale;
    p.setTransform(tx, ty, 0, scale);
    return;
  }

  const hw = shape.w / 2;
  const hh = shape.h / 2;
  const centreDevX = (shape.x + hw - view.originX) * scale;
  const centreDevY = (shape.y + hh - view.originY) * scale;

  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const rotHw = scale * (cos * hw - sin * hh);
  const rotHh = scale * (sin * hw + cos * hh);

  p.setTransform(centreDevX - rotHw, centreDevY - rotHh, rotation, scale);
}

function isHugeShape(shape: Shape, view: ViewState): boolean {
  return view.scale * Math.max(shape.w, shape.h) > HUGE_SCALE_THRESHOLD;
}

/**
 * Huge-shape handling — see the PRECISION CONTRACT in backends/types.ts and
 * the ~64px-of-jitter-at-1e9 example it gives.
 *
 * The problem isn't just "big numbers"; it's that the shape's far edge, once
 * run through `scale`, lands astronomically far outside the viewport in
 * device space, and that huge intermediate value's float32 rounding error
 * bleeds back into the (small, visible) near edge once it shares a matrix
 * multiplication with it.
 *
 * Fix: re-anchor LOCAL (0,0) at the VISIBLE corner of the shape — the
 * intersection of its world AABB with `view.visible` — instead of its true
 * corner, computing that intersection in float64 first. That corner is always
 * within (or at the boundary of) the viewport, so its device-space position
 * is small and exact, and the box we actually draw (the clipped box) only
 * ever needs small local coordinates.
 *
 * Known limitation (documented rather than solved here): this re-derives a
 * box, which is all today's ShapeUtil-less fallback needs. A future ShapeUtil
 * that must paint real CONTENT across a huge shape (a pattern fill, say)
 * would need to apply the same re-anchoring to its own geometry, or be handed
 * a clip rect through DrawContext — see the report for the suggested
 * follow-up. Rotated huge shapes (rotation !== 0) are not re-anchored either;
 * that combination is rare, and combining rotation with re-anchoring is
 * substantially more involved, so it falls back to the normal transform and
 * may show the documented edge jitter.
 */
function drawHugeShape(p: Painter, shape: Shape, view: ViewState): void {
  if (shape.rotation !== 0) {
    setShapeTransform(p, shape, view);
    p.beginPath();
    p.rect(0, 0, shape.w, shape.h);
    p.stroke(FALLBACK_COLOR, { width: 1 / view.scale, dash: null });
    return;
  }

  const vis = view.visible;
  const clipX0 = Math.max(shape.x, vis.x);
  const clipY0 = Math.max(shape.y, vis.y);
  const clipX1 = Math.min(shape.x + shape.w, vis.x + vis.w);
  const clipY1 = Math.min(shape.y + shape.h, vis.y + vis.h);
  if (clipX1 <= clipX0 || clipY1 <= clipY0) return; // nothing of it is actually visible

  const scale = view.scale;
  const tx = (clipX0 - view.originX) * scale;
  const ty = (clipY0 - view.originY) * scale;
  p.setTransform(tx, ty, 0, scale);
  p.beginPath();
  p.rect(0, 0, clipX1 - clipX0, clipY1 - clipY0);
  p.stroke(FALLBACK_COLOR, { width: 1 / scale, dash: null });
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
      return FALLBACK_COLOR;
  }
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

export function createRenderer(opts: RendererOpts): Renderer {
  const { host, store, backend, resolve } = opts;
  const isDark = opts.isDark ?? ((): boolean => false);

  backend.attach(host);

  let vw = 0;
  let vh = 0;
  let dpr = 1;

  const EMPTY_RECT: Rect = { x: 0, y: 0, w: 0, h: 0 };
  let currentView: ViewState = {
    originX: 0,
    originY: 0,
    scale: 1,
    vw: 0,
    vh: 0,
    dw: 0,
    dh: 0,
    dpr: 1,
    visible: EMPTY_RECT,
  };

  const dirty = { static: true, active: true, overlay: true };

  let activeIds: readonly ShapeId[] = [];
  const activeIdSet = new Set<ShapeId>();
  let previewShapes: readonly Shape[] = [];
  let overlayPainter: OverlayPainter | null = null;

  // Reused every frame — never reallocated on the hot path.
  const cullBuffer: ShapeId[] = [];
  const visibleSet = new Set<ShapeId>();
  let orderedCache: Shape[] = [];
  let orderedVersion = -1;
  let orderedPageId: string | null = null;

  // Populated via setSelected(); surfaced to shape utils as DrawContext.selected.
  const selectedSet = new Set<ShapeId>();
  // Populated via setGhosted(); drawn faded on the active layer.
  const ghostedSet = new Set<ShapeId>();
  let ghostedIds: readonly ShapeId[] = [];

  const drawCtx: DrawContext = {
    view: currentView,
    resolve,
    onScreenPx: 0,
    selected: false,
    now: 0,
  };

  const stats: RenderStats = {
    fps: 0,
    frameMs: 0,
    visible: 0,
    total: 0,
    tilesBlitted: 0,
    tilesDrawn: 0,
  };
  const frameTimes = new Array<number>(FPS_WINDOW).fill(0);
  let frameCount = 0;

  let running = false;
  let rafHandle: number | null = null;

  function scheduleFrame(): void {
    if (!running || rafHandle !== null) return;
    rafHandle = requestAnimationFrame(tick);
  }

  function tick(now: number): void {
    rafHandle = null;
    if (!dirty.static && !dirty.active && !dirty.overlay) return; // nothing to do — stay idle
    render(now);
  }

  function drawShape(p: Painter, shape: Shape, view: ViewState, now: number, alpha = 1): void {
    if (alpha !== 1) {
      p.save();
      p.setAlpha(alpha);
      try {
        drawShapeInner(p, shape, view, now);
      } finally {
        p.restore();
      }
      return;
    }
    drawShapeInner(p, shape, view, now);
  }

  /**
   * World rects of every FRAME ancestor of `shape`, outermost first.
   *
   * Frames are clipping containers: content dragged past a frame's edge must
   * be cut off, not spill across the board. The chain is walked rather than
   * cached because it is almost always 0 or 1 deep, and a cache would have to
   * be invalidated on every re-parent.
   */
  function frameClipsFor(shape: Shape): Rect[] {
    if (shape.parent === null) return EMPTY_CLIPS;
    let cur: ShapeId | null = shape.parent;
    const seen = new Set<ShapeId>();
    let out: Rect[] | null = null;
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const anc: Shape | undefined = store.get(cur);
      if (!anc) break;
      if (anc.type === 'frame') {
        (out ??= []).unshift({ x: anc.x, y: anc.y, w: anc.w, h: anc.h });
      }
      cur = anc.parent;
    }
    return out ?? EMPTY_CLIPS;
  }

  function applyFrameClips(p: Painter, clips: readonly Rect[], view: ViewState): void {
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i]!;
      // Device space: reduce against the camera origin in float64 first, per
      // the precision contract in backends/types.ts.
      p.setTransform(0, 0, 0, 1);
      p.beginPath();
      p.rect(
        (c.x - view.originX) * view.scale,
        (c.y - view.originY) * view.scale,
        c.w * view.scale,
        c.h * view.scale
      );
      p.clip();
    }
  }

  function drawShapeInner(p: Painter, shape: Shape, view: ViewState, now: number): void {
    const clips = frameClipsFor(shape);
    if (clips.length > 0) {
      p.save();
      applyFrameClips(p, clips, view);
      try {
        drawShapeUnclipped(p, shape, view, now);
      } finally {
        p.restore();
      }
      return;
    }
    drawShapeUnclipped(p, shape, view, now);
  }

  function drawShapeUnclipped(p: Painter, shape: Shape, view: ViewState, now: number): void {
    const screenW = shape.w * view.scale;
    const screenH = shape.h * view.scale;
    const onScreenCss = Math.max(screenW, screenH) / view.dpr;

    if (onScreenCss < LOD_SKIP_PX) return;

    if (onScreenCss < LOD_PROXY_PX) {
      setShapeTransform(p, shape, view);
      p.beginPath();
      p.rect(0, 0, shape.w, shape.h);
      p.fill(proxyColor(shape, resolve));
      return;
    }

    if (isHugeShape(shape, view)) {
      drawHugeShape(p, shape, view);
      return;
    }

    setShapeTransform(p, shape, view);

    if (hasShapeUtil(shape.type)) {
      drawCtx.onScreenPx = screenH / view.dpr;
      drawCtx.selected = selectedSet.has(shape.id);
      drawCtx.now = now;
      getShapeUtil(shape.type).draw(shape as never, p, drawCtx);
    } else {
      // Every ShapeType has a util once registerAllShapeUtils() has run, so
      // reaching here means registration was skipped. Draw a box so the shape
      // is not silently invisible, and say so once — a blank canvas with no
      // error is far harder to diagnose than an ugly one with a warning.
      warnMissingUtil(shape.type);
      p.beginPath();
      p.rect(0, 0, shape.w, shape.h);
      p.stroke(FALLBACK_COLOR, { width: 1 / view.scale, dash: null });
    }
  }

  function render(now: number): void {
    const frameStart = performance.now();

    currentView = toView(store.page.camera, vw, vh, dpr);
    drawCtx.view = currentView;
    const view = currentView;

    if (store.version !== orderedVersion || store.pageId !== orderedPageId) {
      orderedCache = store.ordered();
      orderedVersion = store.version;
      orderedPageId = store.pageId;
    }

    cullBuffer.length = 0;
    store.index.query(view.visible, cullBuffer);
    visibleSet.clear();
    for (let i = 0; i < cullBuffer.length; i++) visibleSet.add(cullBuffer[i]!);

    if (dirty.static) {
      const p = backend.begin('static', view);
      drawBackground(store.page.background, p, { view, resolve, dark: isDark() });
      for (let i = 0; i < orderedCache.length; i++) {
        const shape = orderedCache[i]!;
        if (shape.hidden) continue;
        // Both are drawn on the active layer instead.
        if (activeIdSet.has(shape.id) || ghostedSet.has(shape.id)) continue;
        if (!visibleSet.has(shape.id)) continue;
        drawShape(p, shape, view, now);
      }
      backend.end('static');
      dirty.static = false;
    }

    if (dirty.active) {
      const p = backend.begin('active', view);
      for (let i = 0; i < activeIds.length; i++) {
        const shape = store.get(activeIds[i]!);
        if (!shape || shape.hidden) continue;
        drawShape(p, shape, view, now);
      }
      for (let i = 0; i < ghostedIds.length; i++) {
        const shape = store.get(ghostedIds[i]!);
        if (!shape || shape.hidden) continue;
        drawShape(p, shape, view, now, GHOST_ALPHA);
      }
      for (let i = 0; i < previewShapes.length; i++) {
        const shape = previewShapes[i]!;
        if (shape.hidden) continue;
        drawShape(p, shape, view, now);
      }
      backend.end('active');
      dirty.active = false;
    }

    if (dirty.overlay) {
      // Clear BEFORE painting, not after: an animated overlay (the laser trail)
      // calls invalidate('overlay') from inside its own draw to request the
      // next frame, and clearing afterwards would wipe that request and stall
      // the animation.
      dirty.overlay = false;
      const p = backend.begin('overlay', view);
      if (overlayPainter) overlayPainter(p, view);
      backend.end('overlay');
    }

    const frameMs = performance.now() - frameStart;
    frameTimes[frameCount % FPS_WINDOW] = frameMs;
    frameCount++;
    const n = Math.min(frameCount, FPS_WINDOW);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += frameTimes[i]!;
    const avgMs = sum / n;

    stats.frameMs = frameMs;
    stats.fps = avgMs > 0 ? 1000 / avgMs : 0;
    stats.visible = cullBuffer.length;
    stats.total = store.index.size;
    stats.tilesBlitted = 0; // no tile cache until Wave 5
    stats.tilesDrawn = 0;
  }

  return {
    invalidate(layer: Layer | 'all' = 'all'): void {
      if (layer === 'all') {
        dirty.static = true;
        dirty.active = true;
        dirty.overlay = true;
      } else {
        dirty[layer] = true;
      }
      scheduleFrame();
    },

    invalidateArea(_area: Rect): void {
      // No tile cache yet (Wave 5), so there's no finer grain than "redraw
      // the static layer" — a per-tile version of this lands once that does.
      void _area;
      dirty.static = true;
      scheduleFrame();
    },

    setActive(ids: readonly ShapeId[]): void {
      activeIds = ids;
      activeIdSet.clear();
      for (const id of ids) activeIdSet.add(id);
      dirty.static = true;
      dirty.active = true;
      scheduleFrame();
    },

    setGhosted(ids: readonly ShapeId[]): void {
      ghostedIds = ids;
      ghostedSet.clear();
      for (const id of ids) ghostedSet.add(id);
      dirty.static = true;
      dirty.active = true;
      scheduleFrame();
    },

    setSelected(ids: readonly ShapeId[]): void {
      selectedSet.clear();
      for (const id of ids) selectedSet.add(id);
      // Selection changes what shapes draw (a selected sticky may dim its
      // label, say), so the static layer is dirty too, not just the overlay.
      dirty.static = true;
      dirty.overlay = true;
      scheduleFrame();
    },

    setPreview(shapes: readonly Shape[]): void {
      previewShapes = shapes;
      dirty.active = true;
      scheduleFrame();
    },

    setOverlayPainter(fn: OverlayPainter | null): void {
      overlayPainter = fn;
      dirty.overlay = true;
      scheduleFrame();
    },

    resize(newVw: number, newVh: number, newDpr: number): void {
      vw = newVw;
      vh = newVh;
      dpr = newDpr;
      backend.resize(vw, vh, dpr);
      dirty.static = true;
      dirty.active = true;
      dirty.overlay = true;
      scheduleFrame();
    },

    get view(): ViewState {
      return currentView;
    },
    get stats(): RenderStats {
      return stats;
    },

    start(): void {
      running = true;
      scheduleFrame();
    },
    stop(): void {
      running = false;
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
    },
    dispose(): void {
      this.stop();
      backend.dispose();
    },
  };
}
