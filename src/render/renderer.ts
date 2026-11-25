/**
 * Renderer — the rAF loop, layer orchestration and culling.
 *
 * Three stacked canvases, because dragging one shape must not re-rasterise the
 * other 20,000:
 *   static  — committed shapes. Backed by the tile cache (render/tilecache.ts)
 *             when the scene is dense; drawn directly when it is sparse.
 *   active  — shapes mid-gesture, plus the shape being drawn right now.
 *   overlay — selection box, handles, snap guides, laser, cursors. Cheap.
 *
 * Hot-path rules, which the 20k-shape stress test will hold you to:
 *   - No allocation inside render(). The cull buffer, the z-rank map, the
 *     visible flags, the proxy batch and the shared DrawContext are all created
 *     once and mutated in place every frame.
 *   - One setTransform per full-detail shape, computed from float64-reduced
 *     values. Shapes too small to matter never reach setTransform at all: they
 *     are skipped, or recorded into a per-colour proxy batch that is filled with
 *     one path per colour (semantic zoom, render/semantic.ts).
 *   - See backends/types.ts for the precision contract and the huge-shape case
 *     (handled below by drawHugeShape).
 *
 * TILES vs DIRECT
 * ---------------
 * Tiles pay off when many shapes are visible (a pan is then a few blits). With
 * few shapes visible, direct drawing is cheaper AND crisper (a tile is blitted
 * at up to ~1.19x magnification). The renderer therefore picks per frame, with
 * hysteresis, from the number of candidate shapes in view: tiles above
 * `directBelow * 4/3`, direct below `directBelow * 2/3`. The visible count in
 * tile mode is re-sampled when the zoom bucket / doc version changes and every
 * 250ms, not every frame.
 *
 * TILE INVALIDATION (what keeps tiles from ever being stale)
 *   - store transactions: the renderer subscribes to the store itself and feeds
 *     every transaction to the cache (bounds-before/after of each patch). A
 *     transaction with no patches (load, setPage) or more than 256 patches
 *     drops everything. The cache additionally compares store.version / pageId
 *     / dpr on every draw and drops everything on mismatch.
 *   - active / ghosted sets: shapes in them are NOT drawn into tiles, so
 *     setActive / setGhosted invalidate the bounds of every id that entered or
 *     left a set, and transactions touching only such shapes invalidate nothing.
 *   - theme: a signature of resolved palette tokens + isDark() is compared each
 *     frame; any change drops everything.
 *   - invalidate('static'): "static CONTENT changed" (an image decode landed).
 *     Drops everything. invalidate('all') is just a redraw request (camera
 *     moves use it), and drops nothing.
 *   - invalidateArea(rect): drops overlapping tiles.
 *   - webfonts finishing loading drop everything.
 *   - selection: tiles are NOT invalidated by selection because no ShapeUtil
 *     reads DrawContext.selected (a unit test enforces that; flip
 *     SELECTION_AFFECTS_TILES if that ever changes).
 *   - zoom: tiles are keyed by zoom bucket, so a zoom (or zoom-epoch renormalise)
 *     simply asks for another bucket; dpr changes drop everything.
 *
 * Idle cost: the rAF loop does not self-perpetuate. invalidate() (and
 * setActive/setPreview/setOverlayPainter, which call it) is what schedules the
 * next frame; a clean renderer holds zero pending `requestAnimationFrame`
 * calls. The one exception is while tiles are still being filled in: the static
 * layer then asks for another frame until the cache reports nothing pending.
 */

import type { Rect, Shape, ShapeId, ViewState } from '@/core/types';
import type { ColorResolver, Layer, Painter, RendererBackend } from '@/render/backends/types';
import type { Store } from '@/core/store';
import { toView } from '@/core/camera';
import { drawBackground } from '@/render/background';
import { getShapeUtil, hasShapeUtil, type DrawContext } from '@/render/shapes';
import {
  createTileCache,
  zoomBucket,
  type TileCache,
  type TileCacheStats,
  type TileCacheTunables,
} from '@/render/tilecache';
import {
  LOD_FULL,
  LOD_PROXY,
  LOD_SKIP,
  lodFade,
  lodFor,
  newProxyStyle,
  proxyStyle,
} from '@/render/semantic';

export interface TileOpts extends Partial<TileCacheTunables> {
  /**
   * Candidate-shape count in view below which the static layer is drawn
   * directly instead of through tiles. Default 600. 0 = always tiles.
   */
  directBelow?: number;
}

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
  /** Tile cache for the static layer. Default true (false disables; object tunes). */
  tiles?: boolean | TileOpts;
  /** Semantic zoom (LOD proxies, label bars, detail blending). Default true. */
  semanticZoom?: boolean;
}

export type RenderMode = 'tiles' | 'direct';

export interface RenderStats {
  fps: number;
  frameMs: number;
  /** Shapes that survived culling this frame (sampled, in tile mode). */
  visible: number;
  total: number;
  /** Tiles composed from cache this frame (blitted or known-empty). */
  tilesBlitted: number;
  /** Visible tiles that were not ready: drawn directly or stood in by a scaled neighbour. */
  tilesDrawn: number;
  // -- additive ----------------------------------------------------------
  /** Static layer path used this frame. */
  mode: RenderMode;
  tilesEnabled: boolean;
  /** Tiles held by the cache. */
  tilesCached: number;
  /** Tiles still wanted but not ready (the next frame is already scheduled). */
  tilesPending: number;
  /** Tiles rasterised this frame (visible + prefetch). */
  tilesRendered: number;
  /** Cumulative visible-tile hit rate since the last resetTileStats(). */
  tileHitRate: number;
  /** Shapes drawn as a flat proxy / skipped by LOD in the last direct or tile pass. */
  proxied: number;
  skipped: number;
}

export interface Renderer {
  /**
   * Request a redraw of the given layers before the next frame.
   * 'static' additionally means "static CONTENT changed" (e.g. an image decode
   * landed) and drops every cached tile; 'all' is a plain redraw request.
   */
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

  // -- additive: A/B switches and cache control ----------------------------
  /** Turn the tile cache on/off at runtime (off drops all tiles). */
  setTilesEnabled(on: boolean): void;
  readonly tilesEnabled: boolean;
  setSemanticZoom(on: boolean): void;
  readonly semanticZoom: boolean;
  /** Drop every cached tile and redraw. */
  invalidateTiles(): void;
  /** The cache itself (null when constructed with tiles:false), for tunables and detailed stats. */
  readonly tileCache: TileCache | null;
  /** Reset the cumulative tile hit-rate counters (benchmarks call this after warm-up). */
  resetTileStats(): void;

  start(): void;
  stop(): void;
  dispose(): void;
}

export type OverlayPainter = (p: import('@/render/backends/types').Painter, view: ViewState) => void;

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Legacy (semantic zoom off) thresholds: skip below / flat proxy below. */
const LEGACY_SKIP_PX = 0.4;
const LEGACY_PROXY_PX = 1.5;
/**
 * Past this, `view.scale * shape.w` (or `.h`) puts the shape's far edge so far
 * outside the viewport, in device px, that Canvas2D's float32 CTM starts
 * visibly mangling it — see the PRECISION CONTRACT in backends/types.ts.
 */
const HUGE_SCALE_THRESHOLD = 1e5;

const FALLBACK_COLOR = '#888888';
/** Opacity for shapes a pending destructive action will remove. */
const GHOST_ALPHA = 0.25;

/**
 * Whether changing the selection must invalidate tiles. False because no
 * ShapeUtil reads DrawContext.selected; renderer.test.ts fails if one starts to.
 */
export const SELECTION_AFFECTS_TILES = false;

const DEFAULT_DIRECT_BELOW = 600;
/** Re-sample the visible count this often while in tile mode. */
const VISIBLE_SAMPLE_MS = 250;
/** More patches than this in one transaction: cheaper to drop every tile. */
const MAX_PATCHES_PER_TX_INVALIDATION = 256;
/** More ids than this entering/leaving active/ghost at once: drop every tile. */
const MAX_SET_DIFF_INVALIDATION = 64;
const PROXY_ALPHA_LEVELS = 16;

/** Palette tokens sampled to notice a theme change under the tile cache. */
const THEME_PROBE: readonly string[] = [
  't:ink',
  't:inkMuted',
  't:surface',
  't:grid',
  't:accent1',
  't:accent2',
  't:accent3',
  't:accent4',
  't:accent5',
  't:accent6',
  't:accent7',
  't:accent8',
  't:accent9',
];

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
 * a clip rect through DrawContext. Rotated huge shapes (rotation !== 0) are
 * not re-anchored either; that combination is rare, and combining rotation
 * with re-anchoring is substantially more involved, so it falls back to the
 * normal transform and may show the documented edge jitter.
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

function legacyProxyColor(shape: Shape, resolve: ColorResolver): string {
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
// Proxy batch
// ---------------------------------------------------------------------------

interface ProxyBucket {
  color: string;
  rects: number[];
}

/**
 * Collects the flat proxy rects of tiny shapes and fills them with one path per
 * (colour, alpha level) instead of one fill per shape. The owner must flush
 * before drawing anything full-detail (so z-order against real shapes holds)
 * and at the end of every pass. Rects are in DEVICE px of the pass's view.
 * Zero allocation once the colour buckets exist.
 */
function createProxyBatch() {
  const levels: Array<Map<string, ProxyBucket>> = [];
  for (let i = 0; i <= PROXY_ALPHA_LEVELS; i++) levels.push(new Map());
  const used: ProxyBucket[] = [];
  const usedLevel: number[] = [];
  let target: Painter | null = null;

  function flush(p?: Painter): void {
    if (used.length === 0) return;
    const out = target ?? p;
    target = null;
    if (!out) {
      used.length = 0;
      usedLevel.length = 0;
      return;
    }
    out.save();
    out.setTransform(0, 0, 0, 1);
    for (let i = 0; i < used.length; i++) {
      const b = used[i] as ProxyBucket;
      const r = b.rects;
      out.beginPath();
      for (let k = 0; k < r.length; k += 4) out.rect(r[k] as number, r[k + 1] as number, r[k + 2] as number, r[k + 3] as number);
      out.setAlpha((usedLevel[i] as number) / PROXY_ALPHA_LEVELS);
      out.fill(b.color);
      r.length = 0;
    }
    out.restore();
    used.length = 0;
    usedLevel.length = 0;
  }

  function add(p: Painter, color: string, alpha: number, x: number, y: number, w: number, h: number): void {
    let level = Math.round(alpha * PROXY_ALPHA_LEVELS);
    if (level <= 0) return;
    if (level > PROXY_ALPHA_LEVELS) level = PROXY_ALPHA_LEVELS;
    if (target !== null && target !== p) flush();
    target = p;
    const m = levels[level] as Map<string, ProxyBucket>;
    let b = m.get(color);
    if (!b) {
      b = { color, rects: [] };
      m.set(color, b);
    }
    if (b.rects.length === 0) {
      used.push(b);
      usedLevel.push(level);
    }
    const r = b.rects;
    r.push(x, y, w, h);
  }

  return {
    add,
    flush,
    get pending(): boolean {
      return used.length > 0;
    },
  };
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
  let orderedCache: Shape[] = [];
  let orderedVersion = -1;
  let orderedPageId: string | null = null;
  const rank = new Map<ShapeId, number>();
  let visibleFlags = new Uint8Array(0);

  // Populated via setSelected(); surfaced to shape utils as DrawContext.selected.
  let selectedSet = new Set<ShapeId>();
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
    mode: 'direct',
    tilesEnabled: false,
    tilesCached: 0,
    tilesPending: 0,
    tilesRendered: 0,
    tileHitRate: 1,
    proxied: 0,
    skipped: 0,
  };
  const frameTimes = new Array<number>(FPS_WINDOW).fill(0);
  let frameCount = 0;

  let running = false;
  let rafHandle: number | null = null;
  let semantic = opts.semanticZoom !== false;

  // Inputs currentView was last computed from; toView is pure, so recompute
  // only when one of them changed.
  let viewCx = NaN;
  let viewCy = NaN;
  let viewMant = NaN;
  let viewDec = NaN;
  let viewVw = -1;
  let viewVh = -1;
  let viewDpr = -1;
  function refreshView(): ViewState {
    const cam = store.page.camera;
    if (
      cam.cx !== viewCx ||
      cam.cy !== viewCy ||
      cam.mantissa !== viewMant ||
      cam.decade !== viewDec ||
      vw !== viewVw ||
      vh !== viewVh ||
      dpr !== viewDpr
    ) {
      currentView = toView(cam, vw, vh, dpr);
      viewCx = cam.cx;
      viewCy = cam.cy;
      viewMant = cam.mantissa;
      viewDec = cam.decade;
      viewVw = vw;
      viewVh = vh;
      viewDpr = dpr;
    }
    return currentView;
  }

  // -- ordering / bounds ------------------------------------------------------

  function ensureOrdered(): void {
    if (store.version === orderedVersion && store.pageId === orderedPageId) return;
    orderedCache = store.ordered();
    orderedVersion = store.version;
    orderedPageId = store.pageId;
    rank.clear();
    for (let i = 0; i < orderedCache.length; i++) rank.set((orderedCache[i] as Shape).id, i);
    if (visibleFlags.length < orderedCache.length) visibleFlags = new Uint8Array(orderedCache.length + 1024);
  }

  /** Util bounds (never under-reports), memoised per immutable shape object. */
  const boundsCache = new WeakMap<Shape, Rect>();
  function boundsOfShape(s: Shape): Rect {
    let b = boundsCache.get(s);
    if (b) return b;
    if (hasShapeUtil(s.type)) {
      b = getShapeUtil(s.type).bounds(s as never);
    } else {
      b = { x: s.x, y: s.y, w: s.w, h: s.h };
    }
    boundsCache.set(s, b);
    return b;
  }

  // -- proxy + LOD ------------------------------------------------------------

  const batch = createProxyBatch();
  const proxyScratch = newProxyStyle();
  let lodSkipped = 0;
  let lodProxied = 0;

  function drawProxy(p: Painter, shape: Shape, view: ViewState, px: number, alpha: number): void {
    lodProxied++;
    let color: string;
    let a: number;
    if (semantic) {
      const st = proxyStyle(shape, proxyScratch);
      color = resolve(st.color);
      a = st.alpha * lodFade(px) * shape.opacity * alpha;
    } else {
      color = legacyProxyColor(shape, resolve);
      a = alpha;
    }
    const sc = view.scale;
    let w = shape.w * sc;
    let h = shape.h * sc;
    let x = (shape.x - view.originX) * sc;
    let y = (shape.y - view.originY) * sc;
    // A hairline-thin shape still has to leave a mark.
    if (w < 1) {
      x -= (1 - w) / 2;
      w = 1;
    }
    if (h < 1) {
      y -= (1 - h) / 2;
      h = 1;
    }
    batch.add(p, color, a, x, y, w, h);
  }

  function flushProxies(p: Painter): void {
    batch.flush(p);
  }

  // -- scheduling ---------------------------------------------------------------

  function scheduleFrame(): void {
    if (!running || rafHandle !== null) return;
    rafHandle = requestAnimationFrame(tick);
  }

  function tick(now: number): void {
    rafHandle = null;
    if (!dirty.static && !dirty.active && !dirty.overlay) return; // nothing to do — stay idle
    render(now);
  }

  // -- drawing a shape ------------------------------------------------------------

  /** LOD for a shape at `view`; writes the on-screen size (CSS px) to `pxOut[0]`. */
  const pxOut = [0];
  function lodOf(shape: Shape, view: ViewState): number {
    const px = Math.max(shape.w, shape.h) * view.scale / view.dpr;
    pxOut[0] = px;
    if (semantic) return lodFor(px, shape.type);
    return px < LEGACY_SKIP_PX ? LOD_SKIP : px < LEGACY_PROXY_PX ? LOD_PROXY : LOD_FULL;
  }

  function drawShape(p: Painter, shape: Shape, view: ViewState, now: number, alpha = 1): void {
    const lod = lodOf(shape, view);
    if (lod === LOD_SKIP) {
      lodSkipped++;
      return;
    }
    if (lod === LOD_PROXY) {
      drawProxy(p, shape, view, pxOut[0] as number, alpha);
      return;
    }
    // Real geometry: anything batched so far sits below it in z-order.
    if (batch.pending) batch.flush(p);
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
    if (isHugeShape(shape, view)) {
      drawHugeShape(p, shape, view);
      return;
    }

    setShapeTransform(p, shape, view);

    if (hasShapeUtil(shape.type)) {
      // Utils read view/scale/dpr from the context; during tile rasterisation
      // `view` is the TILE's view, not the camera's.
      drawCtx.view = view;
      drawCtx.onScreenPx = (shape.h * view.scale) / view.dpr;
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

  // -- tile cache ---------------------------------------------------------------------

  const tileOpts: TileOpts =
    typeof opts.tiles === 'object' && opts.tiles !== null ? opts.tiles : {};
  const directBelow = tileOpts.directBelow ?? DEFAULT_DIRECT_BELOW;
  let tilesOn = opts.tiles !== false;

  const tileCache: TileCache = createTileCache({
    surface: backend,
    index: { query: (a, o) => store.index.query(a, o) },
    getShape: (id) => store.get(id),
    ordered: () => {
      ensureOrdered();
      return orderedCache;
    },
    rankOf: (id) => rank.get(id) ?? 0x7fffffff,
    drawShape: (p, shape, view, now) => drawShape(p, shape, view, now),
    endBatch: flushProxies,
    skip: (s) => activeIdSet.has(s.id) || ghostedSet.has(s.id),
    boundsOf: boundsOfShape,
    // Frame names hang ~17 css px above their frame; text bleeds a little too.
    bleedPx: tileOpts.bleedPx ?? 24,
    bleedWorld: tileOpts.bleedWorld,
    tileBudget: tileOpts.tileBudget,
    msBudget: tileOpts.msBudget,
    maxPixels: tileOpts.maxPixels,
    maxTiles: tileOpts.maxTiles,
    prefetchRing: tileOpts.prefetchRing,
  });

  /** Drop tiles for patches of a committed transaction. */
  /**
   * Keep the z-ordered list in step with property-only edits without the
   * 20k-element re-sort: when a transaction only updates shapes (and not their
   * `index`), the order is unchanged and each entry is swapped for its new
   * object. Anything else (add / remove / reorder / skipped versions) falls
   * back to the full rebuild in ensureOrdered().
   */
  function patchOrdered(patches: readonly import('@/core/types').Patch[]): void {
    if (orderedVersion < 0 || orderedPageId !== store.pageId) return;
    let touched = false;
    for (let i = 0; i < patches.length; i++) {
      const q = patches[i] as import('@/core/types').Patch;
      if (q.op === 'camera') continue;
      if (q.op !== 'update' || 'index' in q.after) return;
      touched = true;
    }
    if (!touched || orderedVersion !== store.version - 1) return;
    for (let i = 0; i < patches.length; i++) {
      const q = patches[i] as import('@/core/types').Patch;
      if (q.op !== 'update') continue;
      const r = rank.get(q.id);
      const s = store.get(q.id);
      if (r === undefined || !s) return; // inconsistent: leave stale, full rebuild next frame
      orderedCache[r] = s;
    }
    orderedVersion = store.version;
  }

  const unsubscribe = store.subscribe((tx) => {
    patchOrdered(tx.patches);
    if (!tilesOn) return;
    const patches = tx.patches;
    if (patches.length === 0 || patches.length > MAX_PATCHES_PER_TX_INVALIDATION) {
      tileCache.invalidateAll();
      return;
    }
    // Shapes on the active/ghost layer are not in any tile, so moving them
    // costs the static layer nothing.
    let relevant = patches;
    if (activeIdSet.size > 0 || ghostedSet.size > 0) {
      relevant = patches.filter((q) => {
        const id = q.op === 'add' || q.op === 'remove' ? q.shape.id : q.op === 'update' ? q.id : null;
        return id === null || !(activeIdSet.has(id) || ghostedSet.has(id));
      });
      if (relevant.length === 0) {
        // Still tell the cache the version moved so its safety net stays quiet.
        tileCache.applyTransaction({ ...tx, patches: [] as typeof patches }, store.version);
        return;
      }
    }
    tileCache.applyTransaction(relevant === patches ? tx : { ...tx, patches: relevant }, store.version);
  });

  function invalidateShapeIds(ids: Iterable<ShapeId>): void {
    for (const id of ids) {
      const s = store.get(id);
      if (!s) continue;
      const b = boundsOfShape(s);
      tileCache.invalidate(b);
    }
  }

  /** Invalidate tiles for ids that entered or left `next` relative to `prev`. */
  function invalidateSetDiff(prev: ReadonlySet<ShapeId>, next: readonly ShapeId[]): void {
    if (!tilesOn) return;
    const nextSet = new Set(next);
    const diff: ShapeId[] = [];
    for (const id of next) if (!prev.has(id)) diff.push(id);
    for (const id of prev) if (!nextSet.has(id)) diff.push(id);
    if (diff.length === 0) return;
    if (diff.length > MAX_SET_DIFF_INVALIDATION) tileCache.invalidateAll();
    else invalidateShapeIds(diff);
  }

  // Theme / webfont changes alter shape pixels without touching the store.
  const themeSig: string[] = new Array<string>(THEME_PROBE.length + 1).fill('');
  function themeChanged(): boolean {
    let changed = false;
    for (let i = 0; i < THEME_PROBE.length; i++) {
      const v = resolve(THEME_PROBE[i] as never);
      if (themeSig[i] !== v) {
        themeSig[i] = v;
        changed = true;
      }
    }
    const d = isDark() ? 'd' : 'l';
    if (themeSig[THEME_PROBE.length] !== d) {
      themeSig[THEME_PROBE.length] = d;
      changed = true;
    }
    return changed;
  }

  let removeFontListener: (() => void) | null = null;
  if (typeof document !== 'undefined' && document.fonts && typeof document.fonts.addEventListener === 'function') {
    const onFonts = (): void => {
      tileCache.invalidateAll();
      dirty.static = true;
      scheduleFrame();
    };
    document.fonts.addEventListener('loadingdone', onFonts);
    removeFontListener = () => document.fonts.removeEventListener('loadingdone', onFonts);
  }

  // Tile-vs-direct decision state.
  let useTilesNow = false;
  let sampledVisible = 0;
  let sampledAt = -Infinity;
  let sampledPage = '';
  let sampledBucket = NaN;

  function sampleVisible(view: ViewState, now: number): number {
    cullBuffer.length = 0;
    store.index.query(view.visible, cullBuffer);
    sampledVisible = cullBuffer.length;
    sampledAt = now;
    sampledPage = store.pageId;
    sampledBucket = zoomBucket(view.scale);
    return sampledVisible;
  }

  // -- static pass ------------------------------------------------------------------------

  function drawStaticDirect(p: Painter, view: ViewState, now: number): void {
    // Cull -> z-rank -> draw in rank order. A byte-flag scan over the ordered
    // list replaces sorting the visible ids (no comparator, no allocation).
    cullBuffer.length = 0;
    store.index.query(view.visible, cullBuffer);
    const n = cullBuffer.length;
    stats.visible = n;
    sampledVisible = n;
    let lo = orderedCache.length;
    let hi = -1;
    for (let i = 0; i < n; i++) {
      const r = rank.get(cullBuffer[i] as ShapeId);
      if (r === undefined) continue;
      visibleFlags[r] = 1;
      if (r < lo) lo = r;
      if (r > hi) hi = r;
    }
    const vis = view.visible;
    const vx1 = vis.x + vis.w;
    const vy1 = vis.y + vis.h;
    for (let i = lo; i <= hi; i++) {
      if (visibleFlags[i] === 0) continue;
      visibleFlags[i] = 0;
      const shape = orderedCache[i] as Shape;
      if (shape.hidden) continue;
      // Both are drawn on the active layer instead.
      if (activeIdSet.has(shape.id) || ghostedSet.has(shape.id)) continue;
      // The index over-reports; exact-test against the util bounds.
      const b = boundsOfShape(shape);
      if (b.x > vx1 || b.x + b.w < vis.x || b.y > vy1 || b.y + b.h < vis.y) continue;
      drawShape(p, shape, view, now);
    }
    flushProxies(p);
  }

  /** Draw the static layer; returns true if another frame is needed (tiles pending). */
  function drawStatic(p: Painter, view: ViewState, now: number): boolean {
    ensureOrdered();
    drawBackground(store.page.background, p, { view, resolve, dark: isDark() });

    if (themeChanged()) tileCache.invalidateAll();

    let tiled = false;
    if (tilesOn && view.dw > 0 && view.dh > 0) {
      // Decide tiles vs direct from the (sampled) visible count, with hysteresis.
      const bucket = zoomBucket(view.scale);
      if (
        !useTilesNow ||
        store.pageId !== sampledPage ||
        bucket !== sampledBucket ||
        now - sampledAt > VISIBLE_SAMPLE_MS
      ) {
        sampleVisible(view, now);
      }
      const hi = directBelow * (4 / 3);
      const lo = directBelow * (2 / 3);
      useTilesNow = directBelow <= 0 ? true : useTilesNow ? sampledVisible >= lo : sampledVisible > hi;
      if (useTilesNow) {
        lodSkipped = 0;
        lodProxied = 0;
        tiled = tileCache.drawStatic(p, view, store.version, store.pageId, now);
        flushProxies(p);
      }
    } else {
      useTilesNow = false;
    }

    if (tiled) {
      const ts: TileCacheStats = tileCache.stats;
      stats.mode = 'tiles';
      stats.visible = sampledVisible;
      stats.tilesBlitted = ts.blitted + ts.empty;
      stats.tilesDrawn = ts.fallback + ts.standIn;
      stats.tilesPending = ts.pending;
      stats.tilesRendered = ts.rendered;
      stats.tilesCached = ts.tiles;
      stats.tileHitRate = ts.hitRate;
      return ts.pending > 0;
    }

    stats.mode = 'direct';
    stats.tilesBlitted = 0;
    stats.tilesDrawn = 0;
    stats.tilesPending = 0;
    stats.tilesRendered = 0;
    stats.tilesCached = tileCache.stats.tiles;
    lodSkipped = 0;
    lodProxied = 0;
    drawStaticDirect(p, view, now);
    return false;
  }

  function render(now: number): void {
    const frameStart = performance.now();
    let needMore = false;

    const view = refreshView();
    drawCtx.view = view;

    ensureOrdered();

    if (dirty.static) {
      const p = backend.begin('static', view);
      needMore = drawStatic(p, view, now);
      backend.end('static');
      dirty.static = false;
      stats.proxied = lodProxied;
      stats.skipped = lodSkipped;
    }

    if (dirty.active) {
      const p = backend.begin('active', view);
      drawCtx.view = view;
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
      flushProxies(p);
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

    if (needMore) {
      // Tiles are still filling in: keep the static layer coming.
      dirty.static = true;
      scheduleFrame();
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
    stats.total = store.index.size;
    stats.tilesEnabled = tilesOn;
  }

  function markAllDirty(): void {
    dirty.static = true;
    dirty.active = true;
    dirty.overlay = true;
  }

  const renderer: Renderer = {
    invalidate(layer: Layer | 'all' = 'all'): void {
      if (layer === 'all') {
        markAllDirty();
      } else {
        dirty[layer] = true;
        if (layer === 'static') tileCache.invalidateAll();
      }
      scheduleFrame();
    },

    invalidateArea(area: Rect): void {
      tileCache.invalidate(area);
      dirty.static = true;
      scheduleFrame();
    },

    setActive(ids: readonly ShapeId[]): void {
      invalidateSetDiff(activeIdSet, ids);
      activeIds = ids;
      activeIdSet.clear();
      for (const id of ids) activeIdSet.add(id);
      dirty.static = true;
      dirty.active = true;
      scheduleFrame();
    },

    setGhosted(ids: readonly ShapeId[]): void {
      invalidateSetDiff(ghostedSet, ids);
      ghostedIds = ids;
      ghostedSet.clear();
      for (const id of ids) ghostedSet.add(id);
      dirty.static = true;
      dirty.active = true;
      scheduleFrame();
    },

    setSelected(ids: readonly ShapeId[]): void {
      if (SELECTION_AFFECTS_TILES) invalidateSetDiff(selectedSet, ids);
      selectedSet = new Set(ids);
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
      markAllDirty();
      scheduleFrame();
    },

    get view(): ViewState {
      // Always the latest camera + size, even before (or without) a frame:
      // a hidden tab never runs rAF, but navigation maths still needs vw/vh.
      return refreshView();
    },
    get stats(): RenderStats {
      return stats;
    },

    setTilesEnabled(on: boolean): void {
      if (on === tilesOn) return;
      tilesOn = on;
      tileCache.invalidateAll();
      useTilesNow = false;
      sampledAt = -Infinity;
      dirty.static = true;
      scheduleFrame();
    },
    get tilesEnabled(): boolean {
      return tilesOn;
    },
    setSemanticZoom(on: boolean): void {
      if (on === semantic) return;
      semantic = on;
      tileCache.invalidateAll();
      dirty.static = true;
      dirty.active = true;
      scheduleFrame();
    },
    get semanticZoom(): boolean {
      return semantic;
    },
    invalidateTiles(): void {
      tileCache.invalidateAll();
      dirty.static = true;
      scheduleFrame();
    },
    get tileCache(): TileCache | null {
      return tileCache;
    },
    resetTileStats(): void {
      tileCache.resetStats();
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
      unsubscribe();
      removeFontListener?.();
      tileCache.dispose();
      backend.dispose();
    },
  };
  return renderer;
}
