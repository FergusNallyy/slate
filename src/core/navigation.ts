/**
 * Navigation — not getting lost on an infinite canvas.
 *
 * An unbounded canvas has one characteristic failure mode: you pan into empty
 * space and nothing on screen tells you which way your work is, or how far. A
 * minimap helps only once you are near something. These three mechanisms are
 * the actual cure:
 *
 *  1. findNearestContent — an expanding ring search outward from where you are
 *     until it finds shapes, then it returns the whole CLUSTER around the
 *     nearest one. Landing on a single lonely rectangle is not "finding your
 *     work"; landing on the group it belongs to is.
 *  2. CameraHistory — browser-style back/forward over JUMPS only. Ordinary
 *     panning is deliberately not recorded: if every drag pushed an entry,
 *     Back would rewind you one nudge at a time and be useless.
 *  3. followLink — teleports to a shape/frame/page a shape points at, pushing
 *     the departure point so Back brings you home.
 *
 * Camera animation interpolates scale in LOG space. Linear interpolation of a
 * 1x -> 1000x zoom spends almost the whole animation in the last few percent
 * and reads as a lurch; log space makes it feel like a constant rate of zoom.
 */

import type { Camera, Rect, Shape, ShapeId, Vec } from '@/core/types';
import type { Store } from '@/core/store';
import { createCamera, fitTo, scaleOf, visibleRect, withScale } from '@/core/camera';
import { hasShapeUtil, getShapeUtil } from '@/render/shapes';

// ---------------------------------------------------------------------------
// Bounds helpers
// ---------------------------------------------------------------------------

/** World bounds of one shape, tolerating a missing ShapeUtil. */
export function shapeBounds(shape: Shape): Rect {
  if (hasShapeUtil(shape.type)) {
    try {
      return getShapeUtil(shape.type).bounds(shape as never);
    } catch {
      /* fall through to the raw box */
    }
  }
  return { x: shape.x, y: shape.y, w: shape.w, h: shape.h };
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const r = Math.max(a.x + a.w, b.x + b.w);
  const bt = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: r - x, h: bt - y };
}

/** True when `b` comes within `gap` of `a` (a inflated by gap overlaps b). */
function withinGap(a: Rect, b: Rect, gap: number): boolean {
  return (
    b.x <= a.x + a.w + gap && b.x + b.w >= a.x - gap && b.y <= a.y + a.h + gap && b.y + b.h >= a.y - gap
  );
}

/** Shortest distance from a point to a rect; 0 when inside. */
function distToRect(p: Vec, r: Rect): number {
  const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.w));
  const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.h));
  return Math.hypot(dx, dy);
}

/** Union of every shape on the current page. Null when the page is empty. */
export function contentBounds(store: Store): Rect | null {
  let acc: Rect | null = null;
  for (const shape of Object.values(store.page.shapes)) {
    if (shape.hidden) continue;
    const b = shapeBounds(shape);
    acc = acc === null ? b : union(acc, b);
  }
  return acc;
}

// ---------------------------------------------------------------------------
// Find nearest work
// ---------------------------------------------------------------------------

export interface NearestResult {
  /** Bounds of the whole cluster, ready to hand to fitTo(). */
  bounds: Rect;
  /** The single closest shape, for selection/highlight. */
  nearest: ShapeId;
  /** Every shape in the cluster. */
  ids: ShapeId[];
  /** Distance from the camera centre to the cluster, in world units. */
  distance: number;
}

/** How far apart two shapes can be and still count as the same cluster. */
function clusterGapFor(seed: Rect): number {
  return Math.max(seed.w, seed.h, 1) * 2.5;
}

/**
 * Expanding ring search outward from the camera centre.
 *
 * Doubling the radius means even a shape 1e9 units away is found in ~40 probes
 * rather than by scanning every shape — and each probe is a spatial-index
 * query, not a full iteration. `skipVisible` lets "find my nearest work" mean
 * "take me somewhere useful" even when a stray shape is already on screen.
 */
export function findNearestContent(
  store: Store,
  camera: Camera,
  vw: number,
  vh: number,
  opts: { skipVisible?: boolean } = {}
): NearestResult | null {
  const centre: Vec = { x: camera.cx, y: camera.cy };
  const total = contentBounds(store);
  if (total === null) return null;

  const exclude = new Set<ShapeId>();
  if (opts.skipVisible) {
    const vis = visibleRect(camera, vw, vh, 0);
    const onScreen: ShapeId[] = [];
    store.index.query(vis, onScreen);
    for (const id of onScreen) exclude.add(id);
  }

  const view = visibleRect(camera, vw, vh, 0);
  let radius = Math.max(view.w, view.h, 1) * 0.5;
  // Enough to reach anything inside the document's own bounds.
  const maxRadius =
    Math.max(
      Math.abs(total.x - centre.x),
      Math.abs(total.x + total.w - centre.x),
      Math.abs(total.y - centre.y),
      Math.abs(total.y + total.h - centre.y)
    ) * 2 + 1;

  const hits: ShapeId[] = [];
  for (let probe = 0; probe < 64; probe += 1) {
    hits.length = 0;
    const area: Rect = {
      x: centre.x - radius,
      y: centre.y - radius,
      w: radius * 2,
      h: radius * 2,
    };
    store.index.query(area, hits);

    const usable = hits.filter((id) => {
      if (exclude.has(id)) return false;
      const s = store.get(id);
      if (s === undefined || s.hidden) return false;
      // Exact test. The index over-reports — notably an overflow set of
      // oversized shapes returned by EVERY query — so without this the first
      // tiny probe "finds" a page-sized backdrop and the ring search stops
      // before it ever reaches your actual work.
      const b = shapeBounds(s);
      return (
        b.x <= area.x + area.w && b.x + b.w >= area.x && b.y <= area.y + area.h && b.y + b.h >= area.y
      );
    });

    if (usable.length > 0) return clusterAround(store, usable, centre);
    if (radius > maxRadius) break;
    radius *= 2;
  }

  // Nothing found by probing (every candidate excluded, say): fall back to the
  // whole page so the button always does something useful.
  const all = Object.keys(store.page.shapes).filter((id) => {
    const s = store.get(id);
    return s !== undefined && !s.hidden && !exclude.has(id);
  });
  if (all.length === 0) return null;
  return clusterAround(store, all, centre);
}

/**
 * Pick the candidate closest to `centre`, then grow a cluster outward from it
 * through the spatial index so we return a coherent region of work rather than
 * one isolated shape.
 */
function clusterAround(store: Store, candidates: ShapeId[], centre: Vec): NearestResult | null {
  // Separate content from scenery BEFORE picking a seed.
  //
  // A page-sized backdrop or frame overlaps everything near it, so proximity
  // alone folds it into the cluster — and because such a shape is usually
  // centred on the work, it is often the *closest* thing too, making it the
  // seed. Either way the fitted camera ends up framing the backdrop rather
  // than the work, which is the opposite of what "find my work" is for.
  //
  // Scenery is judged against the median shape size, not an absolute number,
  // so this adapts to whatever scale the board is drawn at. If EVERYTHING is
  // huge, nothing is scenery and we fall back to the full candidate list.
  const sized = candidates
    .map((id) => ({ id, shape: store.get(id) }))
    .filter((e): e is { id: ShapeId; shape: Shape } => e.shape !== undefined)
    .map((e) => ({ id: e.id, bounds: shapeBounds(e.shape) }))
    .map((e) => ({ ...e, span: Math.max(e.bounds.w, e.bounds.h) }));
  if (sized.length === 0) return null;

  const spans = sized.map((e) => e.span).sort((a, b) => a - b);
  const median = spans[Math.floor(spans.length / 2)] ?? 1;
  const sceneryLimit = Math.max(median, 1) * 20;
  const content = sized.filter((e) => e.span <= sceneryLimit);
  const pool = content.length > 0 ? content : sized;
  const poolIds = new Set(pool.map((e) => e.id));

  let nearest: ShapeId | null = null;
  let nearestDist = Infinity;
  let nearestBounds: Rect | null = null;

  for (const e of pool) {
    const d = distToRect(centre, e.bounds);
    if (d < nearestDist) {
      nearestDist = d;
      nearest = e.id;
      nearestBounds = e.bounds;
    }
  }
  if (nearest === null || nearestBounds === null) return null;

  const gap = clusterGapFor(nearestBounds);
  const seen = new Set<ShapeId>([nearest]);
  const queue: Rect[] = [nearestBounds];
  let bounds = nearestBounds;
  const probe: ShapeId[] = [];

  // Breadth-first growth, capped so a 20k-shape board can't turn one click
  // into a full-document scan.
  while (queue.length > 0 && seen.size < 500) {
    const current = queue.shift() as Rect;
    probe.length = 0;
    store.index.query(
      { x: current.x - gap, y: current.y - gap, w: current.w + gap * 2, h: current.h + gap * 2 },
      probe
    );
    for (const id of probe) {
      if (seen.has(id)) continue;
      const s = store.get(id);
      if (!s || s.hidden) continue;
      const b = shapeBounds(s);
      // The spatial index over-reports by design (cell granularity, plus an
      // overflow set of oversized shapes that every query returns), so the
      // exact test is the caller's job. Skipping it let one page-sized shape
      // join every cluster and drag the fitted camera 1000x too far out.
      if (!withinGap(current, b, gap)) continue;
      if (!poolIds.has(id)) continue; // scenery, not content
      seen.add(id);
      bounds = union(bounds, b);
      queue.push(b);
    }
  }

  return { bounds, nearest, ids: Array.from(seen), distance: nearestDist };
}

// ---------------------------------------------------------------------------
// Camera history (back / forward)
// ---------------------------------------------------------------------------

export interface NavEntry {
  camera: Camera;
  /** Shown in the Back tooltip, e.g. "Flowchart" or "Nearest work". */
  label: string;
  pageId: string;
}

export interface CameraHistory {
  canBack(): boolean;
  canForward(): boolean;
  backLabel(): string | null;
  forwardLabel(): string | null;
  /**
   * Record a departure point. Call this BEFORE moving the camera, and only for
   * jumps — never for ordinary panning, or Back degrades into an undo of every
   * mouse nudge.
   */
  push(entry: NavEntry): void;
  /** The entry to restore, or null. Caller applies the camera. */
  back(current: NavEntry): NavEntry | null;
  forward(current: NavEntry): NavEntry | null;
  clear(): void;
  subscribe(fn: () => void): () => void;
}

export function createCameraHistory(limit = 100): CameraHistory {
  // Entries behind the current position; `forwardStack` holds those ahead.
  const backStack: NavEntry[] = [];
  const forwardStack: NavEntry[] = [];
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const fn of Array.from(listeners)) fn();
  };

  return {
    canBack: () => backStack.length > 0,
    canForward: () => forwardStack.length > 0,
    backLabel: () => backStack[backStack.length - 1]?.label ?? null,
    forwardLabel: () => forwardStack[forwardStack.length - 1]?.label ?? null,

    push(entry) {
      backStack.push(entry);
      if (backStack.length > limit) backStack.shift();
      // A new jump discards the forward trail, exactly like a browser.
      forwardStack.length = 0;
      notify();
    },

    back(current) {
      const entry = backStack.pop();
      if (!entry) return null;
      forwardStack.push(current);
      notify();
      return entry;
    },

    forward(current) {
      const entry = forwardStack.pop();
      if (!entry) return null;
      backStack.push(current);
      notify();
      return entry;
    },

    clear() {
      backStack.length = 0;
      forwardStack.length = 0;
      notify();
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

// ---------------------------------------------------------------------------
// Camera animation
// ---------------------------------------------------------------------------

export interface FlyOpts {
  durationMs?: number;
  /** Honour prefers-reduced-motion by jumping instead of animating. */
  reducedMotion?: boolean;
  onFrame: (cam: Camera) => void;
  onDone?: () => void;
}

const easeInOutCubic = (t: number): number =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

/**
 * Animate from `from` to `to`. Returns a cancel function.
 *
 * Scale is interpolated in log space: a 1x -> 1000x fly animated linearly
 * spends ~97% of its time in the final stretch and reads as a lurch.
 */
export function flyTo(from: Camera, to: Camera, opts: FlyOpts): () => void {
  const duration = opts.reducedMotion ? 0 : (opts.durationMs ?? 420);
  if (duration <= 0) {
    opts.onFrame(to);
    opts.onDone?.();
    return () => {};
  }

  const s0 = Math.log(scaleOf(from));
  const s1 = Math.log(scaleOf(to));
  const start = performance.now();
  let raf = 0;
  let cancelled = false;

  const step = (now: number): void => {
    if (cancelled) return;
    const t = Math.min((now - start) / duration, 1);
    const e = easeInOutCubic(t);
    const cam = withScale(
      {
        cx: from.cx + (to.cx - from.cx) * e,
        cy: from.cy + (to.cy - from.cy) * e,
        mantissa: from.mantissa,
        decade: from.decade,
      },
      Math.exp(s0 + (s1 - s0) * e)
    );
    opts.onFrame(cam);
    if (t < 1) {
      raf = requestAnimationFrame(step);
    } else {
      opts.onDone?.();
    }
  };

  raf = requestAnimationFrame(step);
  return () => {
    cancelled = true;
    cancelAnimationFrame(raf);
  };
}

/** Camera framing `bounds`, clamped so a tiny shape does not zoom absurdly. */
export function cameraForBounds(bounds: Rect, vw: number, vh: number, maxScale = 2): Camera {
  const cx = bounds.x + bounds.w / 2;
  const cy = bounds.y + bounds.h / 2;

  // A zero-sized viewport is not a reason to zoom to the minimum scale, but
  // that is what fitTo's arithmetic produces (available width collapses to its
  // 1e-6 floor, giving a scale of ~1e-10 which clamps to MIN_SCALE). This
  // happens for real: clicking "find my work" after a reload but before the
  // ResizeObserver has sized the canvas used to strand you at 1e-7 zoom.
  // Centre on the target and leave the scale alone instead.
  if (!(vw > 0) || !(vh > 0)) return createCamera(cx, cy, 1);

  const fitted = fitTo(bounds, vw, vh, 64);
  const s = scaleOf(fitted);
  if (s <= maxScale) return fitted;
  return createCamera(fitted.cx, fitted.cy, maxScale);
}
