/**
 * Live snapping: grid, object alignment, equal spacing, size matching, parent
 * frame, and angle snap. Runs while a shape is dragged, resized or created.
 *
 * Structure
 * ---------
 *  - PURE CORE: `computeSnap(moving, candidates, opts, out?)`. Rects in, result
 *    out; no DOM, no Store, no camera. This is what the tests exercise.
 *  - STORE LAYER: `gatherCandidates`, `snapForEditor`. Pull candidates from the
 *    spatial index, build options from the editor, call the core.
 *  - RENDER: `drawSnapOverlay` paints a result with the overlay.ts helpers.
 *
 * UNITS. Every tolerance is a SCREEN-pixel threshold converted to world units
 * as `thresholdPx / scale`, where `scale` is CSS px per world unit
 * (camera.scaleOf, i.e. view.scale / view.dpr). A fixed world tolerance would be
 * impossible to hit zoomed out and hair-trigger zoomed in.
 * DEFAULT: 8 CSS px (DEFAULT_THRESHOLD_PX), compared inclusively (<=).
 *
 * PRIORITY. X and Y are resolved independently. Within an axis every
 * non-grid proposal (alignment, frame, equal spacing, size match) competes on
 * distance and the CLOSEST wins (ties: first offered, i.e. alignment before
 * spacing before size). The grid is considered only when nothing else is within
 * threshold: matching a neighbour beats matching an invisible grid.
 * Once the winning delta is fixed, EVERY proposal that lands on exactly that
 * delta contributes its guides/badges, so one snap can show an alignment guide
 * and equal-spacing badges together.
 *
 * PERFORMANCE BUDGET (runs on every pointer move of every drag).
 *  - Candidates: gathered from the spatial index limited to the visible
 *    viewport, exact-tested (the index over-reports), capped at the nearest
 *    MAX_CANDIDATES (200).
 *  - computeSnap is O(n) per axis per feature with n <= 200: roughly 4 linear
 *    passes per axis, well under 0.1 ms on a desktop CPU. Budget: < 1 ms per
 *    call, i.e. under 1/16th of a 16.6 ms frame. The test asserts a generous
 *    ceiling.
 *  - Allocation: zero in steady state when the caller passes a reused
 *    `SnapResult` (see createSnapResult); rect, guides and badges are pooled
 *    on it. gatherCandidates likewise reuses module scratch and the caller's
 *    `out` array. Without `out`, computeSnap allocates one result per call.
 *
 * Guide/badge vocabulary
 *  - SnapGuide.axis 'x' = a VERTICAL line at world x = pos, spanning y in
 *    [from, to]; axis 'y' = a HORIZONTAL line at y = pos spanning x in
 *    [from, to].
 *  - SnapBadge.axis 'x' = a gap measured along x (from..to) drawn at world y =
 *    cross; 'y' = a gap measured along y drawn at world x = cross.
 */

import type { BackgroundStyle, Rect, Shape, ShapeId, Vec, ViewState } from '@/core/types';
import type { Editor } from '@/editor';
import type { Painter } from '@/render/backends/types';
import { scaleOf, visibleRect } from '@/core/camera';
import { snapAngle } from '@/core/geometry';
import { rotatedBounds } from '@/core/geometry';

/**
 * The rect snapping aligns to: the shape's own geometric box, NOT its render
 * bounds.
 *
 * `shapeBounds` inflates by stroke width so culling never clips a shape — a
 * rendering concern. Using it here misaligned every snap by half a stroke
 * (2.25 world units at the default width), because the shape being dragged is
 * tracked by its raw box while candidates came back padded. Worse, two shapes
 * with different stroke widths would refuse to align at all.
 *
 * Rotated shapes have no meaningful unrotated edge, so they fall back to the
 * axis-aligned bounds of the rotated box.
 */
function layoutBox(shape: Shape): Rect {
  const raw = { x: shape.x, y: shape.y, w: shape.w, h: shape.h };
  return shape.rotation === 0 ? raw : rotatedBounds(raw, shape.rotation);
}
import { effectiveStep } from '@/render/background';
import { drawAlignmentGuide, drawDistanceBadge } from '@/render/overlay';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default snap distance in CSS (screen) pixels. */
export const DEFAULT_THRESHOLD_PX = 8;
/** Nearest candidates considered per call. */
export const MAX_CANDIDATES = 200;
/** Angle snap step / tolerance, degrees. */
export const ANGLE_STEP_DEG = 15;
export const ANGLE_TOL_DEG = 5;

const MAX_GUIDES = 12;
const MAX_BADGES = 8;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type SnapAxis = 'x' | 'y';
export type SnapSource = 'object' | 'frame' | 'spacing' | 'size' | 'grid';
export type GuideKind = 'align' | 'frame' | 'size';

export interface SnapGuide {
  axis: SnapAxis;
  /** World coordinate of the line (x for axis 'x', y for axis 'y'). */
  pos: number;
  /** Span along the other axis, covering the moving shape and everything matched. */
  from: number;
  to: number;
  kind: GuideKind;
  /** Index into the candidates array of the matched shape, -1 for the frame. */
  ref: number;
}

export interface SnapBadge {
  axis: SnapAxis;
  /** Gap extent along `axis`. */
  from: number;
  to: number;
  /** World coordinate on the perpendicular axis where the badge sits. */
  cross: number;
  /** Gap length in world units (`to - from`). */
  value: number;
}

export interface SnapResult {
  /** The adjusted rect (a copy; the input is never mutated). */
  rect: Rect;
  /** Net edge movement applied on each axis (move: translation; resize: moving-edge delta). */
  dx: number;
  dy: number;
  snapX: SnapSource | null;
  snapY: SnapSource | null;
  guides: SnapGuide[];
  badges: SnapBadge[];
}

export interface SnapOptions {
  /** CSS px per world unit (camera.scaleOf). Required. */
  scale: number;
  /** Screen-space threshold; default DEFAULT_THRESHOLD_PX. */
  thresholdPx?: number;
  /** Ctrl held: disable everything. */
  suspend?: boolean;
  /** Visible grid step in world units (see visibleGridStep); 0/undefined = grid snap off. */
  gridStep?: number;
  /** Toggles for individual features; all default to true. */
  objects?: boolean;
  spacing?: boolean;
  sizeMatch?: boolean;
  /**
   * Resize mode. Which edge(s) move: x = -1 left, +1 right, 0 none; same for y
   * (-1 top, +1 bottom). Omit for a move. Creating a shape by dragging from a
   * corner is a resize with {x: 1, y: 1}.
   */
  resize?: { x: -1 | 0 | 1; y: -1 | 0 | 1 } | null;
  /** Parent frame's rect (world): its edges and centre become snap lines. */
  frame?: Rect | null;
  /** Override MAX_CANDIDATES. */
  maxCandidates?: number;
}

// ---------------------------------------------------------------------------
// Result pooling
// ---------------------------------------------------------------------------

interface PooledResult extends SnapResult {
  _g?: SnapGuide[];
  _b?: SnapBadge[];
}

/** Create a reusable result. Pass the same one to every computeSnap call of a drag. */
export function createSnapResult(): SnapResult {
  return { rect: { x: 0, y: 0, w: 0, h: 0 }, dx: 0, dy: 0, snapX: null, snapY: null, guides: [], badges: [] };
}

// ---------------------------------------------------------------------------
// Per-axis scratch state (module level: no allocation per call)
// ---------------------------------------------------------------------------

interface Prop {
  on: boolean;
  delta: number;
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

interface AxisState {
  /** Best delta so far and its magnitude. */
  delta: number;
  abs: number;
  src: SnapSource | null;
  /** Resize sign for this axis (0 = move mode). */
  s: -1 | 0 | 1;
  size: number;
  tol: number;
  props: [Prop, Prop, Prop];
}

function mkProp(): Prop {
  return { on: false, delta: 0, a0: 0, a1: 0, b0: 0, b1: 0 };
}
function mkState(): AxisState {
  return { delta: 0, abs: Infinity, src: null, s: 0, size: 0, tol: 0, props: [mkProp(), mkProp(), mkProp()] };
}
const AX: [AxisState, AxisState] = [mkState(), mkState()];

function offer(st: AxisState, delta: number, src: SnapSource): void {
  const a = Math.abs(delta);
  if (a > st.tol || a >= st.abs) return;
  // A resize must never invert the box.
  if (st.s !== 0 && st.size + st.s * delta < 0) return;
  st.abs = a;
  st.delta = delta;
  st.src = src;
}

const pos = (r: Rect, a: 0 | 1): number => (a === 0 ? r.x : r.y);
const len = (r: Rect, a: 0 | 1): number => (a === 0 ? r.w : r.h);

// ---------------------------------------------------------------------------
// Solving one axis
// ---------------------------------------------------------------------------

function solveAxis(
  a: 0 | 1,
  m: Rect,
  cands: readonly Rect[],
  n: number,
  o: SnapOptions,
  tol: number,
  st: AxisState,
): void {
  const resizing = !!o.resize;
  const s = resizing ? (a === 0 ? o.resize!.x : o.resize!.y) : 0;
  st.delta = 0;
  st.abs = Infinity;
  st.src = null;
  st.s = s;
  st.tol = tol;
  const mp = pos(m, a);
  const ms = len(m, a);
  st.size = ms;
  for (const p of st.props) p.on = false;

  // Resizing with no edge moving on this axis: nothing to snap.
  if (resizing && s === 0) return;

  const nl = resizing ? 1 : 3;
  const edgeOff = s > 0 ? ms : 0;

  // 1. Alignment (objects, then frame).
  if (o.objects !== false) {
    for (let i = 0; i < n; i++) {
      alignAgainst(cands[i]!, a, mp, ms, nl, edgeOff, st, 'object');
    }
  }
  if (o.frame) alignAgainst(o.frame, a, mp, ms, nl, edgeOff, st, 'frame');

  // 2. Equal spacing (move only).
  if (!resizing && o.spacing !== false) spacingAxis(a, m, cands, n, st);

  // 3. Size matching (resize only).
  if (resizing && o.sizeMatch !== false) {
    for (let i = 0; i < n; i++) offer(st, s * (len(cands[i]!, a) - ms), 'size');
  }

  // 4. Grid, only when nothing else is in range.
  if (st.src === null && o.gridStep && o.gridStep > 0) {
    const step = o.gridStep;
    const edge = mp + (resizing ? edgeOff : 0);
    offer(st, Math.round(edge / step) * step - edge, 'grid');
  }
}

function alignAgainst(
  c: Rect,
  a: 0 | 1,
  mp: number,
  ms: number,
  nl: number,
  edgeOff: number,
  st: AxisState,
  src: SnapSource,
): void {
  const cp = pos(c, a);
  const cs = len(c, a);
  for (let k = 0; k < nl; k++) {
    const ml = mp + (nl === 3 ? k * 0.5 * ms : edgeOff);
    for (let j = 0; j < 3; j++) offer(st, cp + j * 0.5 * cs - ml, src);
  }
}

function propose(st: AxisState, k: 0 | 1 | 2, delta: number, a0: number, a1: number, b0: number, b1: number): void {
  const p = st.props[k];
  p.on = Math.abs(delta) <= st.tol;
  if (!p.on) return;
  p.delta = delta;
  p.a0 = a0;
  p.a1 = a1;
  p.b0 = b0;
  p.b1 = b1;
  offer(st, delta, 'spacing');
}

/**
 * Equal spacing along axis `a` among shapes sharing the moving rect's "row"
 * (overlap on the other axis). L/R are the nearest neighbours on each side,
 * LL/RR the next ones out. Three proposals:
 *   0. between L and R: centre the mover so both gaps match;
 *   1. extend past L: new gap equals the existing gap LL..L;
 *   2. extend before R: new gap equals the existing gap R..RR.
 */
function spacingAxis(a: 0 | 1, m: Rect, cands: readonly Rect[], n: number, st: AxisState): void {
  const b: 0 | 1 = a === 0 ? 1 : 0;
  const mp = pos(m, a);
  const ms = len(m, a);
  const rp = pos(m, b);
  const rs = len(m, b);
  const mc = mp + ms / 2;

  let L = -1;
  let R = -1;
  let Lr = -Infinity;
  let Rl = Infinity;
  for (let i = 0; i < n; i++) {
    const c = cands[i]!;
    const cp = pos(c, b);
    if (cp + len(c, b) <= rp || cp >= rp + rs) continue; // not in the row
    const p = pos(c, a);
    const s = len(c, a);
    const cc = p + s / 2;
    if (cc < mc) {
      if (p + s > Lr) {
        Lr = p + s;
        L = i;
      }
    } else if (cc > mc) {
      if (p < Rl) {
        Rl = p;
        R = i;
      }
    }
  }
  if (L < 0 && R < 0) return;

  const Lp = L >= 0 ? pos(cands[L]!, a) : 0;
  const Rr = R >= 0 ? Rl + len(cands[R]!, a) : 0;
  let LL = -1;
  let RR = -1;
  let LLr = -Infinity;
  let RRl = Infinity;
  for (let i = 0; i < n; i++) {
    if (i === L || i === R) continue;
    const c = cands[i]!;
    const cp = pos(c, b);
    if (cp + len(c, b) <= rp || cp >= rp + rs) continue;
    const p = pos(c, a);
    const r = p + len(c, a);
    if (L >= 0 && r <= Lp && r > LLr) {
      LLr = r;
      LL = i;
    }
    if (R >= 0 && p >= Rr && p < RRl) {
      RRl = p;
      RR = i;
    }
  }

  if (L >= 0 && R >= 0) {
    const space = Rl - Lr - ms;
    if (space >= 0) {
      const np = Lr + space / 2;
      propose(st, 0, np - mp, Lr, np, np + ms, Rl);
    }
  }
  if (L >= 0 && LL >= 0) {
    const g = Lp - LLr;
    if (g > 0) propose(st, 1, Lr + g - mp, LLr, Lp, Lr, Lr + g);
  }
  if (R >= 0 && RR >= 0) {
    const g = RRl - Rr;
    if (g > 0) {
      const np = Rl - g - ms;
      propose(st, 2, np - mp, Rr, RRl, np + ms, Rl);
    }
  }
}

// ---------------------------------------------------------------------------
// Emitting guides / badges for the winning delta
// ---------------------------------------------------------------------------

function addGuide(
  out: PooledResult,
  count: number,
  axis: SnapAxis,
  p: number,
  from: number,
  to: number,
  kind: GuideKind,
  ref: number,
  eps: number,
): number {
  const pool = out._g!;
  for (let i = 0; i < count; i++) {
    const g = pool[i]!;
    if (g.axis === axis && g.kind === kind && Math.abs(g.pos - p) <= eps && (kind !== 'size' || g.ref === ref)) {
      if (from < g.from) g.from = from;
      if (to > g.to) g.to = to;
      return count;
    }
  }
  if (count >= MAX_GUIDES) return count;
  const g = (pool[count] ??= { axis, pos: 0, from: 0, to: 0, kind, ref });
  g.axis = axis;
  g.pos = p;
  g.from = from;
  g.to = to;
  g.kind = kind;
  g.ref = ref;
  return count + 1;
}

function addBadge(
  out: PooledResult,
  count: number,
  axis: SnapAxis,
  from: number,
  to: number,
  cross: number,
  eps: number,
): number {
  const pool = out._b!;
  for (let i = 0; i < count; i++) {
    const bd = pool[i]!;
    if (bd.axis === axis && Math.abs(bd.from - from) <= eps && Math.abs(bd.to - to) <= eps) return count;
  }
  if (count >= MAX_BADGES) return count;
  const bd = (pool[count] ??= { axis, from: 0, to: 0, cross: 0, value: 0 });
  bd.axis = axis;
  bd.from = from;
  bd.to = to;
  bd.cross = cross;
  bd.value = to - from;
  return count + 1;
}

// ---------------------------------------------------------------------------
// computeSnap
// ---------------------------------------------------------------------------

/**
 * Snap `moving` against `candidates`.
 *
 * `candidates` must already exclude the moving shapes and locked/hidden ones
 * (gatherCandidates does). Only the first `maxCandidates` are examined, so sort
 * nearest-first if you pass more than that.
 *
 * Pass a reused `out` (createSnapResult) on the hot path to avoid allocation.
 */
export function computeSnap(
  moving: Rect,
  candidates: readonly Rect[],
  opts: SnapOptions,
  out: SnapResult = createSnapResult(),
): SnapResult {
  const res = out as PooledResult;
  res._g ??= [];
  res._b ??= [];
  const r = res.rect;
  r.x = moving.x;
  r.y = moving.y;
  r.w = moving.w;
  r.h = moving.h;
  res.dx = 0;
  res.dy = 0;
  res.snapX = null;
  res.snapY = null;
  res.guides.length = 0;
  res.badges.length = 0;

  if (opts.suspend || !(opts.scale > 0) || !Number.isFinite(opts.scale)) return res;

  const tol = (opts.thresholdPx ?? DEFAULT_THRESHOLD_PX) / opts.scale;
  const n = Math.min(candidates.length, opts.maxCandidates ?? MAX_CANDIDATES);
  const sx = AX[0];
  const sy = AX[1];
  solveAxis(0, moving, candidates, n, opts, tol, sx);
  solveAxis(1, moving, candidates, n, opts, tol, sy);

  // Apply.
  res.snapX = sx.src;
  res.snapY = sy.src;
  if (sx.src) {
    res.dx = sx.delta;
    if (!opts.resize) r.x += sx.delta;
    else if (sx.s > 0) r.w += sx.delta;
    else {
      r.x += sx.delta;
      r.w -= sx.delta;
    }
  }
  if (sy.src) {
    res.dy = sy.delta;
    if (!opts.resize) r.y += sy.delta;
    else if (sy.s > 0) r.h += sy.delta;
    else {
      r.y += sy.delta;
      r.h -= sy.delta;
    }
  }

  // Emit guides + badges for non-grid snaps.
  const mag = Math.max(Math.abs(r.x), Math.abs(r.y), Math.abs(r.x + r.w), Math.abs(r.y + r.h));
  const eps = Math.max(tol * 1e-3, mag * 1e-15);
  let gc = 0;
  let bc = 0;
  const resizing = !!opts.resize;
  for (let ai = 0; ai < 2; ai++) {
    const a = ai as 0 | 1;
    const st = AX[a];
    if (st.src === null || st.src === 'grid') continue;
    const axis: SnapAxis = a === 0 ? 'x' : 'y';
    const b: 0 | 1 = a === 0 ? 1 : 0;
    const mp = pos(r, a);
    const ms = len(r, a);
    const mb0 = pos(r, b);
    const mb1 = mb0 + len(r, b);
    const nl = resizing ? 1 : 3;
    const edgeOff = st.s > 0 ? ms : 0;

    // Alignment guides (objects and frame). Index n stands for the frame.
    for (let i = 0; i <= n; i++) {
      const isFrame = i === n;
      if (isFrame ? !opts.frame : opts.objects === false) continue;
      const c = isFrame ? opts.frame! : candidates[i]!;
      const cp = pos(c, a);
      const cs = len(c, a);
      const cb0 = pos(c, b);
      const cb1 = cb0 + len(c, b);
      for (let k = 0; k < nl; k++) {
        const ml = mp + (nl === 3 ? k * 0.5 * ms : edgeOff);
        for (let j = 0; j < 3; j++) {
          const cl = cp + j * 0.5 * cs;
          if (Math.abs(cl - ml) <= eps) {
            gc = addGuide(
              res,
              gc,
              axis,
              cl,
              Math.min(mb0, cb0),
              Math.max(mb1, cb1),
              isFrame ? 'frame' : 'align',
              isFrame ? -1 : i,
              eps,
            );
          }
        }
      }
    }

    // Size-match guides.
    if (resizing && opts.sizeMatch !== false) {
      for (let i = 0; i < n; i++) {
        const c = candidates[i]!;
        if (Math.abs(len(c, a) - ms) > eps) continue;
        const cb0 = pos(c, b);
        gc = addGuide(res, gc, axis, mp + edgeOff, Math.min(mb0, cb0), Math.max(mb1, cb0 + len(c, b)), 'size', i, eps);
      }
    }

    // Equal-spacing badges.
    if (!resizing) {
      const cross = (mb0 + mb1) / 2;
      for (const p of st.props) {
        if (!p.on || Math.abs(p.delta - st.delta) > eps) continue;
        bc = addBadge(res, bc, axis, p.a0, p.a1, cross, eps);
        bc = addBadge(res, bc, axis, p.b0, p.b1, cross, eps);
      }
    }
  }
  for (let i = 0; i < gc; i++) res.guides.push(res._g![i]!);
  for (let i = 0; i < bc; i++) res.badges.push(res._b![i]!);
  return res;
}

// ---------------------------------------------------------------------------
// Angle snap
// ---------------------------------------------------------------------------

export interface AngleSnapOptions {
  stepDeg?: number;
  tolDeg?: number;
  suspend?: boolean;
}

const DEG = Math.PI / 180;

/** Snap a rotation (radians) to multiples of 15 degrees within 5 degrees. */
export function snapRotation(radians: number, opts: AngleSnapOptions = {}): number {
  if (opts.suspend) return radians;
  return snapAngle(radians, (opts.stepDeg ?? ANGLE_STEP_DEG) * DEG, (opts.tolDeg ?? ANGLE_TOL_DEG) * DEG);
}

/**
 * Snap the free end of a line/arrow so its angle from `anchor` is a multiple of
 * the step, preserving length. Returns `out` (or a new Vec); equals `end` when
 * no snap applies.
 */
export function snapLineEnd(anchor: Vec, end: Vec, opts: AngleSnapOptions = {}, out: Vec = { x: 0, y: 0 }): Vec {
  out.x = end.x;
  out.y = end.y;
  if (opts.suspend) return out;
  const dx = end.x - anchor.x;
  const dy = end.y - anchor.y;
  const l = Math.hypot(dx, dy);
  if (l === 0) return out;
  const ang = Math.atan2(dy, dx);
  const snapped = snapRotation(ang, opts);
  if (snapped === ang) return out;
  out.x = anchor.x + Math.cos(snapped) * l;
  out.y = anchor.y + Math.sin(snapped) * l;
  return out;
}

// ---------------------------------------------------------------------------
// Store-backed layer
// ---------------------------------------------------------------------------

/** The grid step the user can currently see, in world units (0 when no grid). */
export function visibleGridStep(background: BackgroundStyle, cssScale: number): number {
  if (background.kind === 'none') return 0;
  return effectiveStep(background, cssScale);
}

interface Cand {
  r: Rect;
  d: number;
}
const candPool: Cand[] = [];
const candSel: Cand[] = [];
const idScratch: ShapeId[] = [];
const skipSet = new Set<ShapeId>();
const ancSet = new Set<ShapeId>();

type GatherEditor = Pick<Editor, 'store' | 'camera' | 'vw' | 'vh'>;

/**
 * Snap candidates for a drag: visible, unlocked, not-hidden shapes that are not
 * being moved (nor descendants of them, nor their ancestors; the parent frame
 * is handled via `SnapOptions.frame`). Arrows are skipped: their bounds are
 * derived from routing and make noisy snap targets.
 *
 * Limited to the viewport, exact-tested (the spatial index over-reports), and
 * capped to the `max` nearest to `near` (default MAX_CANDIDATES). Rects are
 * written into `out`, reusing its existing Rect objects.
 */
export function gatherCandidates(
  editor: GatherEditor,
  excludeIds: Iterable<ShapeId>,
  near?: Rect,
  out: Rect[] = [],
  max: number = MAX_CANDIDATES,
): Rect[] {
  const store = editor.store;
  skipSet.clear();
  ancSet.clear();
  for (const id of excludeIds) {
    skipSet.add(id);
    let p = store.get(id)?.parent ?? null;
    while (p !== null && !ancSet.has(p)) {
      ancSet.add(p);
      p = store.get(p)?.parent ?? null;
    }
  }

  const view = visibleRect(editor.camera, editor.vw, editor.vh);
  idScratch.length = 0;
  store.index.query(view, idScratch);

  const ncx = near ? near.x + near.w / 2 : view.x + view.w / 2;
  const ncy = near ? near.y + near.h / 2 : view.y + view.h / 2;
  let count = 0;
  for (let i = 0; i < idScratch.length; i++) {
    const id = idScratch[i]!;
    if (skipSet.has(id) || ancSet.has(id)) continue;
    const shape = store.get(id);
    if (!shape || shape.hidden || shape.locked || shape.type === 'arrow') continue;
    // Skip anything inside a moving or hidden container.
    let blocked = false;
    let p = shape.parent;
    while (p !== null) {
      const ps = store.get(p);
      if (skipSet.has(p) || (ps !== undefined && ps.hidden)) {
        blocked = true;
        break;
      }
      p = ps ? ps.parent : null;
    }
    if (blocked) continue;
    const b = layoutBox(shape);
    // Exact visibility test.
    if (b.x > view.x + view.w || b.x + b.w < view.x || b.y > view.y + view.h || b.y + b.h < view.y) continue;
    const slot = (candPool[count] ??= { r: { x: 0, y: 0, w: 0, h: 0 }, d: 0 });
    slot.r.x = b.x;
    slot.r.y = b.y;
    slot.r.w = b.w;
    slot.r.h = b.h;
    const dx = b.x + b.w / 2 - ncx;
    const dy = b.y + b.h / 2 - ncy;
    slot.d = dx * dx + dy * dy;
    count++;
  }

  candSel.length = 0;
  for (let i = 0; i < count; i++) candSel.push(candPool[i]!);
  if (count > max) {
    candSel.sort((p, q) => p.d - q.d);
    count = max;
  }
  for (let i = 0; i < count; i++) {
    const src = candSel[i]!.r;
    const dst = (out[i] ??= { x: 0, y: 0, w: 0, h: 0 });
    dst.x = src.x;
    dst.y = src.y;
    dst.w = src.w;
    dst.h = src.h;
  }
  out.length = count;
  return out;
}

/** Bounds of the frame that directly contains the first of `ids`, or null. Call once per drag. */
export function parentFrameRect(editor: Pick<Editor, 'store'>, ids: Iterable<ShapeId>): Rect | null {
  for (const id of ids) {
    const parent = editor.store.get(id)?.parent;
    if (!parent) return null;
    const p = editor.store.get(parent);
    return p && p.type === 'frame' ? layoutBox(p) : null;
  }
  return null;
}

export interface EditorSnapOptions {
  suspend?: boolean;
  /** Grid snapping on/off (default true). Uses the VISIBLE grid step. */
  grid?: boolean;
  objects?: boolean;
  spacing?: boolean;
  sizeMatch?: boolean;
  thresholdPx?: number;
  resize?: SnapOptions['resize'];
  /** Pass parentFrameRect() once per drag; null = no frame. */
  frame?: Rect | null;
}

const gatherOut: Rect[] = [];

/**
 * One-call store-backed snap for tools: gathers candidates, derives the scale
 * and visible grid step from the editor, runs computeSnap. For long drags,
 * cache the candidates yourself (they do not change mid-drag) and call
 * computeSnap directly.
 */
export function snapForEditor(
  editor: GatherEditor,
  moving: Rect,
  excludeIds: Iterable<ShapeId>,
  o: EditorSnapOptions = {},
  out?: SnapResult,
): SnapResult {
  const scale = scaleOf(editor.camera);
  if (o.suspend) return computeSnap(moving, [], { scale, suspend: true }, out);
  const cands = gatherCandidates(editor, excludeIds, moving, gatherOut);
  return computeSnap(
    moving,
    cands,
    {
      scale,
      thresholdPx: o.thresholdPx,
      gridStep: o.grid === false ? 0 : visibleGridStep(editor.store.page.background, scale),
      objects: o.objects,
      spacing: o.spacing,
      sizeMatch: o.sizeMatch,
      resize: o.resize,
      frame: o.frame,
    },
    out,
  );
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function fmtGap(v: number): string {
  const r = Math.round(v);
  return Math.abs(v - r) < 0.05 || Math.abs(v) >= 100 ? String(r) : v.toFixed(1);
}

const _a: Vec = { x: 0, y: 0 };
const _b: Vec = { x: 0, y: 0 };

/** Paint a snap result's guides and equal-gap badges onto the overlay layer. */
export function drawSnapOverlay(result: SnapResult, p: Painter, view: ViewState): void {
  if (result.guides.length === 0 && result.badges.length === 0) return;
  p.save();
  for (const g of result.guides) {
    if (g.axis === 'x') {
      _a.x = g.pos;
      _a.y = g.from;
      _b.x = g.pos;
      _b.y = g.to;
    } else {
      _a.x = g.from;
      _a.y = g.pos;
      _b.x = g.to;
      _b.y = g.pos;
    }
    drawAlignmentGuide(p, view, _a, _b);
  }
  for (const bd of result.badges) {
    if (bd.axis === 'x') {
      _a.x = bd.from;
      _a.y = bd.cross;
      _b.x = bd.to;
      _b.y = bd.cross;
    } else {
      _a.x = bd.cross;
      _a.y = bd.from;
      _b.x = bd.cross;
      _b.y = bd.to;
    }
    drawAlignmentGuide(p, view, _a, _b);
    _a.x = (_a.x + _b.x) / 2;
    _a.y = (_a.y + _b.y) / 2;
    drawDistanceBadge(p, view, _a, fmtGap(bd.value));
  }
  p.restore();
}
