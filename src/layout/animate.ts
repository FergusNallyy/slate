/**
 * Animated layout — easing shapes into their new positions.
 *
 * When tidy or auto-layout moves 40 shapes at once, the user loses track of
 * which went where. Easing them into place keeps the mapping legible.
 *
 * UNDO. The animation writes many intermediate positions, and none of them may
 * reach history. The mechanism rests on two facts from core/history.ts and
 * core/store.ts:
 *
 *  - An ephemeral transaction is skipped by the history listener entirely.
 *  - An update's recorded `before` value is read from the shape at the moment
 *    the update runs, so a batched final write made on top of mid-tween
 *    positions would record the last INTERMEDIATE frame as its `before`. Undo
 *    would then stop at that frame instead of at the original layout.
 *
 * So the lifecycle is:
 *  1. Snapshot the original geometry of every moved shape.
 *  2. Each frame: one ephemeral transaction, which history never sees.
 *  3. On completion (or cancel): first restore the originals with one more
 *     ephemeral transaction, so the document is back where the animation
 *     started, then write the final positions once inside history.batch().
 *     Those final writes record the true originals as their `before` values,
 *     so a single undo returns every shape to where it began.
 *
 * Camera animation lives in core/navigation.ts (flyTo); this module follows
 * the same rAF / easing / cancel / reduced-motion shape but animates shapes.
 */

import type { Shape, ShapeId } from '@/core/types';
import type { Store } from '@/core/store';
import type { History } from '@/core/history';

export const DEFAULT_LAYOUT_DURATION_MS = 220;
export const DEFAULT_LAYOUT_LABEL = 'Auto layout';
/**
 * Stagger spreads start times across this fixed window, so the total duration
 * is duration + STAGGER_SPAN_MS however many shapes move.
 */
export const STAGGER_SPAN_MS = 120;

export interface LayoutTarget {
  x: number;
  y: number;
  /** Omit to leave the shape's width untouched. */
  w?: number;
  /** Omit to leave the shape's height untouched. */
  h?: number;
}

export interface LayoutMove {
  id: ShapeId;
  to: LayoutTarget;
}

/**
 * `index`: start order follows the order of `moves`.
 * `distance`: shorter journeys start first, so the long ones lead off last.
 */
export type LayoutStagger = 'none' | 'index' | 'distance';

export interface AnimateLayoutOpts {
  /** Undo tooltip label. Defaults to "Auto layout". */
  label?: string;
  durationMs?: number;
  /** Off by default. */
  stagger?: LayoutStagger;
  /** Overrides the prefers-reduced-motion media query. */
  reducedMotion?: boolean;
  /** Injected clock, for tests. Defaults to performance.now(). */
  now?: () => number;
  /** Injected frame scheduler, for tests. Defaults to requestAnimationFrame. */
  raf?: (cb: () => void) => unknown;
  /** Cancels a frame scheduled by `raf`. */
  caf?: (handle: unknown) => void;
}

/** Ease-out cubic. Fast start, gentle landing. 0 -> 0, 1 -> 1, monotonic. */
export function easeOutCubic(t: number): number {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  const u = 1 - c;
  return 1 - u * u * u;
}

// ---------------------------------------------------------------------------
// Plan: precomputed once per animation, never per frame
// ---------------------------------------------------------------------------

interface Track {
  id: ShapeId;
  /** Original geometry, captured when the animation starts. */
  fx: number;
  fy: number;
  fw: number;
  fh: number;
  /** Target geometry. */
  tx: number;
  ty: number;
  tw: number;
  th: number;
  hasW: boolean;
  hasH: boolean;
  delayMs: number;
  /** Reused for every frame so a frame does not allocate per shape. */
  patch: Partial<Shape>;
}

interface Plan {
  label: string;
  durationMs: number;
  /** Extra time the stagger adds on top of durationMs. Zero when off. */
  spanMs: number;
  tracks: Track[];
}

function buildPlan(store: Store, moves: readonly LayoutMove[], label: string, durationMs: number, stagger: LayoutStagger): Plan {
  // A repeated id keeps its last target.
  const latest = new Map<ShapeId, LayoutMove>();
  for (const m of moves) latest.set(m.id, m);

  const tracks: Track[] = [];
  for (const m of latest.values()) {
    const s = store.get(m.id);
    if (s === undefined) continue;
    const hasW = m.to.w !== undefined;
    const hasH = m.to.h !== undefined;
    tracks.push({
      id: m.id,
      fx: s.x,
      fy: s.y,
      fw: s.w,
      fh: s.h,
      tx: m.to.x,
      ty: m.to.y,
      tw: hasW ? (m.to.w as number) : s.w,
      th: hasH ? (m.to.h as number) : s.h,
      hasW,
      hasH,
      delayMs: 0,
      patch: { x: s.x, y: s.y },
    });
  }

  const spanMs = stagger !== 'none' && tracks.length > 1 ? STAGGER_SPAN_MS : 0;
  if (spanMs > 0) {
    const order = tracks.slice();
    if (stagger === 'distance') {
      const dist = (t: Track): number => Math.hypot(t.tx - t.fx, t.ty - t.fy);
      order.sort((a, b) => dist(a) - dist(b));
    }
    const last = order.length - 1;
    order.forEach((t, rank) => {
      t.delayMs = (spanMs * rank) / last;
    });
  }

  return { label, durationMs, spanMs, tracks };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** One ephemeral transaction for the whole frame. Invisible to history. */
function writeFrame(store: Store, plan: Plan, elapsedMs: number): void {
  store.transact(
    plan.label,
    (tx) => {
      for (const t of plan.tracks) {
        if (store.get(t.id) === undefined) continue;
        const p = (elapsedMs - t.delayMs) / plan.durationMs;
        const e = easeOutCubic(p);
        const patch = t.patch;
        patch.x = t.fx + (t.tx - t.fx) * e;
        patch.y = t.fy + (t.ty - t.fy) * e;
        if (t.hasW) patch.w = t.fw + (t.tw - t.fw) * e;
        if (t.hasH) patch.h = t.fh + (t.th - t.fh) * e;
        tx.update(t.id, patch);
      }
    },
    { ephemeral: true }
  );
}

/** Silently put every track back to the geometry it started with. */
function restoreOriginals(store: Store, plan: Plan): void {
  store.transact(
    plan.label,
    (tx) => {
      for (const t of plan.tracks) {
        if (store.get(t.id) === undefined) continue;
        const patch: Partial<Shape> = { x: t.fx, y: t.fy };
        if (t.hasW) patch.w = t.fw;
        if (t.hasH) patch.h = t.fh;
        tx.update(t.id, patch);
      }
    },
    { ephemeral: true }
  );
}

/**
 * Write the final positions as the single undoable step. Because
 * restoreOriginals ran first, each recorded `before` is the true original.
 */
function commitFinal(store: Store, history: History, plan: Plan): void {
  history.batch(plan.label, () =>
    store.transact(plan.label, (tx) => {
      for (const t of plan.tracks) {
        if (store.get(t.id) === undefined) continue;
        const patch: Partial<Shape> = { x: t.tx, y: t.ty };
        if (t.hasW) patch.w = t.tw;
        if (t.hasH) patch.h = t.th;
        tx.update(t.id, patch);
      }
    })
  );
}

/** Ends an animation: originals back, then the finals as one history entry. */
function settle(store: Store, history: History, plan: Plan): void {
  restoreOriginals(store, plan);
  commitFinal(store, history, plan);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** The running animation per store. At most one per store at a time. */
const running = new WeakMap<Store, () => void>();

function cancelRunning(store: Store): void {
  const finish = running.get(store);
  if (finish) finish();
}

/**
 * Finish any in-flight layout animation for `store` immediately, jumping to the
 * final positions and committing its single history entry.
 *
 * Call this BEFORE undo/redo. While an animation is in flight the operation has
 * no history entry yet — the entry is written when it settles — so an undo
 * during that window silently undoes the PREVIOUS operation instead. In testing
 * that deleted nine shapes rather than reverting a tidy.
 *
 * The window is only ~220ms at 60fps, but requestAnimationFrame is frozen while
 * a tab is hidden, so backgrounding the app mid-animation leaves the document
 * half-written with no undo entry for an unbounded time. Settling on
 * visibilitychange (see installLayoutSettleGuards) closes that hole too.
 */
export function settlePendingLayout(store: Store): void {
  cancelRunning(store);
}

/** True while an animation is in flight for this store. */
export function hasPendingLayout(store: Store): boolean {
  return running.get(store) !== undefined;
}

/**
 * Settle pending animations when the page is hidden, so a backgrounded tab
 * never sits in a half-animated state with no undo entry. Returns a disposer.
 */
export function installLayoutSettleGuards(store: Store): () => void {
  const onHide = (): void => {
    if (document.visibilityState === 'hidden') settlePendingLayout(store);
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', onHide);
  return () => {
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', onHide);
  };
}

function prefersReducedMotion(): boolean {
  try {
    return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

const defaultNow = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const defaultRaf = (cb: () => void): unknown =>
  typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame(() => cb()) : setTimeout(cb, 16);

const defaultCaf = (handle: unknown): void => {
  if (typeof globalThis.cancelAnimationFrame === 'function' && typeof handle === 'number') {
    globalThis.cancelAnimationFrame(handle);
  } else {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
};

/**
 * Ease each shape from its current geometry to its target. Returns a cancel
 * function, which jumps straight to the final layout. Either way the whole
 * animation is exactly one undo entry.
 */
export function animateLayout(
  store: Store,
  history: History,
  moves: readonly LayoutMove[],
  opts: AnimateLayoutOpts = {}
): () => void {
  // A previous animation settles first, which gives it its own history entry
  // and leaves the shapes in a known state for this one to start from.
  cancelRunning(store);

  const label = opts.label ?? DEFAULT_LAYOUT_LABEL;
  const durationMs = Math.max(0, opts.durationMs ?? DEFAULT_LAYOUT_DURATION_MS);
  const plan = buildPlan(store, moves, label, durationMs, opts.stagger ?? 'none');
  if (plan.tracks.length === 0) return () => {};

  const reduced = opts.reducedMotion ?? prefersReducedMotion();
  if (reduced || durationMs <= 0) {
    // No intermediate writes exist, so there is nothing to restore first.
    commitFinal(store, history, plan);
    return () => {};
  }

  const now = opts.now ?? defaultNow;
  const raf = opts.raf ?? defaultRaf;
  const caf = opts.caf ?? defaultCaf;
  const totalMs = plan.durationMs + plan.spanMs;
  const startedAt = now();

  let handle: unknown = null;
  let scheduled = false;
  let finished = false;

  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (scheduled) caf(handle);
    scheduled = false;
    handle = null;
    if (running.get(store) === finish) running.delete(store);
    settle(store, history, plan);
  };

  const frame = (): void => {
    scheduled = false;
    if (finished) return;
    const elapsed = Math.max(0, now() - startedAt);
    if (elapsed >= totalMs) {
      finish();
      return;
    }
    writeFrame(store, plan, elapsed);
    handle = raf(frame);
    scheduled = true;
  };

  running.set(store, finish);
  handle = raf(frame);
  scheduled = true;
  return finish;
}

/**
 * Move shapes with no animation. Same single-undo-entry guarantee. Cancels any
 * running animation first so its positions are not left half-written.
 */
export function instantLayout(store: Store, history: History, moves: readonly LayoutMove[], label: string): void {
  cancelRunning(store);
  const plan = buildPlan(store, moves, label, 0, 'none');
  if (plan.tracks.length === 0) return;
  commitFinal(store, history, plan);
}
