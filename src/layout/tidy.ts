/**
 * Tidy — align, distribute, match size, grid pack, row/column tidy, strategy
 * auto-pick and snap-to-grid.
 *
 * Structure: a PURE CORE (everything taking `readonly Rect[]` and returning new
 * `Rect[]` of the same length and order; no DOM, no Store) plus a thin APPLY
 * LAYER (`planTidy`, `applyTidy`, `tidyFrame`) that filters shapes, diffs the
 * result into moves and writes them in one undo entry.
 *
 * Conventions
 *  - Rects are WORLD-space axis-aligned boxes (core/types.ts). Never
 *    parent-relative.
 *  - Deterministic: every sort has a full tie-break chain ending in input index;
 *    no randomness, no object-key iteration.
 *  - Idempotent: running an operation on its own output moves nothing (beyond
 *    float noise, which `planTidy` filters with `moveTolerance`).
 *  - Arrows are re-routed by tools/arrow.ts#installArrowSync, which listens to
 *    x/y/w/h/rotation updates on non-arrow shapes. This module relies on that
 *    and never calls rerouteArrowsFor.
 */

import type { Rect, Shape, ShapeId, TidyStrategy } from '@/core/types';
import type { Store } from '@/core/store';
import type { History } from '@/core/history';
import { shapeBounds } from '@/core/navigation';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type AlignEdge = 'left' | 'centerX' | 'right' | 'top' | 'centerY' | 'bottom';
export type DistributeAxis = 'horizontal' | 'vertical';
export type DistributeMode = 'gaps' | 'centers';
export type MatchDim = 'width' | 'height' | 'both';
export type MatchTarget = 'largest' | 'smallest' | 'key';
export type TidyAxis = 'rows' | 'columns';
export type ConcreteStrategy = 'rows' | 'columns' | 'grid';

export type TidyOp =
  | { kind: 'align'; edge: AlignEdge }
  | { kind: 'distribute'; axis: DistributeAxis; mode: DistributeMode }
  | { kind: 'match'; dim: MatchDim; target: MatchTarget }
  | { kind: 'grid' }
  | { kind: 'tidy'; strategy: TidyStrategy }
  | { kind: 'snap'; step: number };

export interface TidyOptions {
  /** Key object for align / match-size-to-key. Ignored if not in the usable selection. */
  keyId?: ShapeId;
  /** Grid pack gutter in world units. Default 16. */
  gutter?: number;
  /** Force the grid column count (clamped to 1..n). Default: auto by aspect ratio. */
  columns?: number;
  /** Match size: resize about each shape's centre (default) or keep its top-left. */
  resizeAbout?: 'center' | 'topLeft';
  /** Override the undo label. */
  label?: string;
}

export interface TidyItem {
  id: ShapeId;
  rect: Rect;
  locked?: boolean;
  hidden?: boolean;
}

export interface Move {
  id: ShapeId;
  x: number;
  y: number;
  w: number;
  h: number;
}

export const DEFAULT_GUTTER = 16;
/** Row/column clustering tolerance, as a fraction of the median cross-axis size. */
export const ROW_TOLERANCE = 0.5;

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

function copyRects(rects: readonly Rect[]): Rect[] {
  return rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
}

function bbox(rects: readonly Rect[]): Rect {
  if (rects.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    if (r.x < x0) x0 = r.x;
    if (r.y < y0) y0 = r.y;
    if (r.x + r.w > x1) x1 = r.x + r.w;
    if (r.y + r.h > y1) y1 = r.y + r.h;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function transposeRect(r: Rect): Rect {
  return { x: r.y, y: r.x, w: r.h, h: r.w };
}

function transposeAll(rects: readonly Rect[]): Rect[] {
  return rects.map(transposeRect);
}

/** Float noise allowance: absolute 1e-6 plus a magnitude-scaled term for 1e9-class coordinates. */
export function moveTolerance(magnitude: number): number {
  return 1e-6 + 1e-14 * Math.abs(magnitude);
}

function differs(a: number, b: number): boolean {
  return Math.abs(a - b) > moveTolerance(Math.max(Math.abs(a), Math.abs(b)));
}

// ---------------------------------------------------------------------------
// 1. Align
// ---------------------------------------------------------------------------

/** Align to the selection's bounding box, or to `rects[keyIndex]` when given. */
export function alignRects(rects: readonly Rect[], edge: AlignEdge, keyIndex?: number): Rect[] {
  const out = copyRects(rects);
  if (out.length === 0) return out;
  const key = keyIndex !== undefined ? rects[keyIndex] : undefined;
  const t = key ?? bbox(rects);
  for (const r of out) {
    switch (edge) {
      case 'left':
        r.x = t.x;
        break;
      case 'right':
        r.x = t.x + t.w - r.w;
        break;
      case 'centerX':
        r.x = t.x + t.w / 2 - r.w / 2;
        break;
      case 'top':
        r.y = t.y;
        break;
      case 'bottom':
        r.y = t.y + t.h - r.h;
        break;
      case 'centerY':
        r.y = t.y + t.h / 2 - r.h / 2;
        break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Distribute
// ---------------------------------------------------------------------------

/**
 * Equal gaps or equal centres along one axis. The two extreme shapes stay put;
 * only interior shapes move. Fewer than 3 shapes: nothing to do. Equal-gaps mode
 * also does nothing when the extremes are too close for the shapes to fit in order.
 */
export function distributeRects(rects: readonly Rect[], axis: DistributeAxis, mode: DistributeMode): Rect[] {
  const out = copyRects(rects);
  const n = out.length;
  if (n < 3) return out;
  // Work on the x axis; transpose for vertical.
  const work = axis === 'horizontal' ? out : transposeAll(out);
  const order = work
    .map((_, i) => i)
    .sort((a, b) => {
      const ra = work[a] as Rect;
      const rb = work[b] as Rect;
      if (mode === 'centers') {
        return ra.x + ra.w / 2 - (rb.x + rb.w / 2) || ra.x - rb.x || a - b;
      }
      return ra.x - rb.x || ra.x + ra.w / 2 - (rb.x + rb.w / 2) || a - b;
    });
  const first = work[order[0] as number] as Rect;
  const last = work[order[n - 1] as number] as Rect;
  if (mode === 'centers') {
    const c0 = first.x + first.w / 2;
    const c1 = last.x + last.w / 2;
    for (let k = 1; k < n - 1; k++) {
      const r = work[order[k] as number] as Rect;
      r.x = c0 + ((c1 - c0) * k) / (n - 1) - r.w / 2;
    }
  } else {
    const span = last.x + last.w - first.x;
    let total = 0;
    for (const i of order) total += (work[i] as Rect).w;
    const gap = (span - total) / (n - 1);
    // With a negative gap (shapes cannot fit without overlapping) equal spacing
    // can leave the left-to-right order scrambled, and a second pass would then
    // sort differently and move things again. Only distribute when every shape
    // still lands strictly to the right of its predecessor; otherwise there is
    // not enough room and the selection is left as it is.
    const lefts: number[] = [first.x];
    let cursor = first.x + first.w + gap;
    for (let k = 1; k < n - 1; k++) {
      lefts.push(cursor);
      cursor += (work[order[k] as number] as Rect).w + gap;
    }
    lefts.push(last.x);
    for (let k = 1; k < n; k++) {
      if ((lefts[k] as number) - (lefts[k - 1] as number) <= 1e-9) return copyRects(rects);
    }
    for (let k = 1; k < n - 1; k++) (work[order[k] as number] as Rect).x = lefts[k] as number;
  }
  return axis === 'horizontal' ? work : transposeAll(work);
}

// ---------------------------------------------------------------------------
// 3. Match size
// ---------------------------------------------------------------------------

export function matchSizeRects(
  rects: readonly Rect[],
  dim: MatchDim,
  target: MatchTarget,
  keyIndex?: number,
  about: 'center' | 'topLeft' = 'center',
): Rect[] {
  const out = copyRects(rects);
  if (out.length === 0) return out;
  let tw: number;
  let th: number;
  const key = keyIndex !== undefined ? rects[keyIndex] : undefined;
  if (target === 'key' && key) {
    tw = key.w;
    th = key.h;
  } else if (target === 'smallest') {
    tw = Math.min(...rects.map((r) => r.w));
    th = Math.min(...rects.map((r) => r.h));
  } else {
    // 'largest', and 'key' with no usable key, fall back to largest.
    tw = Math.max(...rects.map((r) => r.w));
    th = Math.max(...rects.map((r) => r.h));
  }
  for (const r of out) {
    if (dim === 'width' || dim === 'both') {
      if (about === 'center') r.x += (r.w - tw) / 2;
      r.w = tw;
    }
    if (dim === 'height' || dim === 'both') {
      if (about === 'center') r.y += (r.h - th) / 2;
      r.h = th;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Row clustering (shared by tidy, grid and auto-pick; columns = transposed)
// ---------------------------------------------------------------------------

/**
 * Cluster rect indices into rows by vertical overlap.
 *
 * Tolerance = median height x 0.5: a rect joins a row when its vertical span
 * overlaps the row's span by MORE than the tolerance. The tolerance is capped at
 * half the smaller of the two spans so short shapes can still join a tall row,
 * and zero-height shapes join a row whose span contains them.
 *
 * Rows come back ordered top to bottom (by median centre), members left to right.
 */
export function clusterRows(rects: readonly Rect[]): number[][] {
  const n = rects.length;
  if (n === 0) return [];
  const tol = ROW_TOLERANCE * median(rects.map((r) => r.h));
  const order = rects
    .map((_, i) => i)
    .sort((a, b) => {
      const ra = rects[a] as Rect;
      const rb = rects[b] as Rect;
      return ra.y + ra.h / 2 - (rb.y + rb.h / 2) || ra.x - rb.x || a - b;
    });
  interface Cluster {
    lo: number;
    hi: number;
    idx: number[];
  }
  const clusters: Cluster[] = [];
  for (const i of order) {
    const r = rects[i] as Rect;
    const lo = r.y;
    const hi = r.y + r.h;
    let best: Cluster | null = null;
    let bestOverlap = -Infinity;
    for (const c of clusters) {
      const overlap = Math.min(hi, c.hi) - Math.max(lo, c.lo);
      const need = Math.min(tol, 0.5 * Math.min(r.h, c.hi - c.lo));
      const joins = need > 0 ? overlap > need : overlap >= 0;
      if (joins && overlap > bestOverlap) {
        best = c;
        bestOverlap = overlap;
      }
    }
    if (best) {
      best.idx.push(i);
      if (lo < best.lo) best.lo = lo;
      if (hi > best.hi) best.hi = hi;
    } else {
      clusters.push({ lo, hi, idx: [i] });
    }
  }
  const medianCy = (c: Cluster): number =>
    median(c.idx.map((i) => (rects[i] as Rect).y + (rects[i] as Rect).h / 2));
  const rows = clusters.map((c) => ({ c, cy: medianCy(c), first: Math.min(...c.idx) }));
  rows.sort((a, b) => a.cy - b.cy || a.first - b.first);
  return rows.map(({ c }) =>
    [...c.idx].sort((a, b) => {
      const ra = rects[a] as Rect;
      const rb = rects[b] as Rect;
      return ra.x - rb.x || ra.x + ra.w / 2 - (rb.x + rb.w / 2) || a - b;
    }),
  );
}

// ---------------------------------------------------------------------------
// 5. Row / column tidy
// ---------------------------------------------------------------------------

function tidyRowsImpl(rects: readonly Rect[]): Rect[] {
  const out = copyRects(rects);
  if (out.length < 2) return out;
  const rows = clusterRows(rects);

  interface RowInfo {
    idx: number[];
    height: number; // tallest member
    top0: number;
    bottom0: number;
  }
  const infos: RowInfo[] = rows.map((idx) => {
    let height = 0;
    let top0 = Infinity;
    let bottom0 = -Infinity;
    for (const i of idx) {
      const r = rects[i] as Rect;
      if (r.h > height) height = r.h;
      if (r.y < top0) top0 = r.y;
      if (r.y + r.h > bottom0) bottom0 = r.y + r.h;
    }
    return { idx, height, top0, bottom0 };
  });

  // Gaps WITHIN each row -> that row's median gap (never negative: overlap is
  // not preserved, which also keeps the sort order stable on a second pass).
  for (const info of infos) {
    const idx = info.idx;
    const gaps: number[] = [];
    for (let k = 0; k + 1 < idx.length; k++) {
      const a = rects[idx[k] as number] as Rect;
      const b = rects[idx[k + 1] as number] as Rect;
      gaps.push(b.x - (a.x + a.w));
    }
    const gap = Math.max(0, median(gaps));
    let cursor = (rects[idx[0] as number] as Rect).x;
    for (const i of idx) {
      const o = out[i] as Rect;
      o.x = cursor;
      cursor += o.w + gap;
    }
  }

  // Gaps BETWEEN rows -> median of the original inter-row gaps.
  const rowGaps: number[] = [];
  for (let k = 0; k + 1 < infos.length; k++) {
    rowGaps.push((infos[k + 1] as RowInfo).top0 - (infos[k] as RowInfo).bottom0);
  }
  const rowGap = Math.max(0, median(rowGaps));
  const first = infos[0] as RowInfo;
  let top = (first.top0 + first.bottom0) / 2 - first.height / 2;
  for (const info of infos) {
    const centre = top + info.height / 2;
    for (const i of info.idx) {
      const o = out[i] as Rect;
      o.y = centre - o.h / 2;
    }
    top += info.height + rowGap;
  }
  return out;
}

/** Tidy into rows (or columns, by transposing the same implementation). */
export function tidyAxisRects(rects: readonly Rect[], axis: TidyAxis): Rect[] {
  if (axis === 'rows') return tidyRowsImpl(rects);
  return transposeAll(tidyRowsImpl(transposeAll(rects)));
}

// ---------------------------------------------------------------------------
// 4. Grid pack
// ---------------------------------------------------------------------------

interface GridLayout {
  rects: Rect[];
  box: Rect;
}

function layoutGrid(
  rects: readonly Rect[],
  order: readonly number[],
  cols: number,
  cw: number,
  ch: number,
  gutter: number,
): GridLayout {
  const out = copyRects(rects);
  for (let k = 0; k < order.length; k++) {
    const i = order[k] as number;
    const r = out[i] as Rect;
    const col = k % cols;
    const row = Math.floor(k / cols);
    r.x = col * (cw + gutter) + (cw - r.w) / 2;
    r.y = row * (ch + gutter) + (ch - r.h) / 2;
  }
  return { rects: out, box: bbox(out) };
}

function aspect(w: number, h: number): number {
  return Math.max(w, 1e-9) / Math.max(h, 1e-9);
}

/**
 * Reading-order grid with uniform gutters. Cells are the size of the widest and
 * tallest member; each shape is centred in its cell. The result keeps the
 * selection's top-left corner. Column count: `opts.columns`, else whichever
 * count gives a bounding box closest in aspect ratio to the original selection.
 */
export function gridPackRects(rects: readonly Rect[], opts: { columns?: number; gutter?: number } = {}): Rect[] {
  const n = rects.length;
  if (n < 2) return copyRects(rects);
  const gutter = Math.max(0, opts.gutter !== undefined && Number.isFinite(opts.gutter) ? opts.gutter : DEFAULT_GUTTER);
  const order = clusterRows(rects).flat();
  let cw = 0;
  let ch = 0;
  for (const r of rects) {
    if (r.w > cw) cw = r.w;
    if (r.h > ch) ch = r.h;
  }
  const original = bbox(rects);
  let best: GridLayout | null = null;
  if (opts.columns !== undefined && Number.isFinite(opts.columns)) {
    const c = Math.min(n, Math.max(1, Math.round(opts.columns)));
    best = layoutGrid(rects, order, c, cw, ch, gutter);
  } else {
    const target = Math.log(aspect(original.w, original.h));
    let bestErr = Infinity;
    for (let c = 1; c <= n; c++) {
      const layout = layoutGrid(rects, order, c, cw, ch, gutter);
      const err = Math.abs(Math.log(aspect(layout.box.w, layout.box.h)) - target);
      if (err < bestErr - 1e-9) {
        best = layout;
        bestErr = err;
      }
    }
  }
  const chosen = best as GridLayout;
  const dx = original.x - chosen.box.x;
  const dy = original.y - chosen.box.y;
  for (const r of chosen.rects) {
    r.x += dx;
    r.y += dy;
  }
  return chosen.rects;
}

// ---------------------------------------------------------------------------
// 6. Strategy auto-pick
// ---------------------------------------------------------------------------

/** Clusterings need at least this many members on average to count as structure. */
const MIN_AVG_CLUSTER = 2;
/** Max normalised cost for an orientation to count as well organised. */
const MAX_BAND_COST = 0.35;

export interface BandScore {
  /** Number of rows (or columns, when transposed) found. */
  clusters: number;
  /** Mean members per cluster. */
  avgSize: number;
  /** RMS cross-axis misalignment, in median-size units. */
  misalignment: number;
  /** Spread of within-cluster gaps, 0..1, in median-size units. */
  gapSpread: number;
  /** misalignment + 0.1 * gapSpread. */
  cost: number;
  /** True when this orientation is a trustworthy organising principle. */
  ok: boolean;
}

/** How well do the rects form rows? (Pass transposed rects to ask about columns.) */
export function scoreRows(rects: readonly Rect[]): BandScore {
  const n = rects.length;
  const rows = clusterRows(rects);
  const medH = median(rects.map((r) => r.h));
  const medW = median(rects.map((r) => r.w));
  let sq = 0;
  const gaps: number[] = [];
  for (const idx of rows) {
    const cys = idx.map((i) => (rects[i] as Rect).y + (rects[i] as Rect).h / 2);
    const m = median(cys);
    for (const cy of cys) sq += (cy - m) * (cy - m);
    for (let k = 0; k + 1 < idx.length; k++) {
      const a = rects[idx[k] as number] as Rect;
      const b = rects[idx[k + 1] as number] as Rect;
      gaps.push(b.x - (a.x + a.w));
    }
  }
  const misalignment = n > 0 && medH > 0 ? Math.sqrt(sq / n) / medH : 0;
  let gapSpread = 0;
  if (gaps.length > 1 && medW > 0) {
    const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
    const variance = gaps.reduce((s, g) => s + (g - mean) * (g - mean), 0) / gaps.length;
    gapSpread = Math.min(1, Math.sqrt(variance) / medW);
  }
  const cost = misalignment + 0.1 * gapSpread;
  const avgSize = rows.length > 0 ? n / rows.length : 0;
  const ok = (rows.length === 1 || avgSize >= MIN_AVG_CLUSTER) && cost <= MAX_BAND_COST;
  return { clusters: rows.length, avgSize, misalignment, gapSpread, cost, ok };
}

/**
 * Decide between rows, columns and grid.
 *
 * Cluster the selection both ways (rows by vertical overlap, columns by
 * horizontal overlap) and score each: RMS misalignment inside clusters plus a
 * small gap-spread term, with the requirement that clusters really have company
 * (average >= 2 members, or a single cluster). Then:
 *   - exactly one orientation is well organised   -> that one
 *   - both are, and one is a single band          -> that band (rows on a tie)
 *   - both are, with several rows AND columns     -> grid (an aligned matrix)
 *   - neither is                                  -> grid (a scattered blob)
 * Zero or one shape returns 'rows' (every operation is a no-op there).
 */
export function chooseStrategy(rects: readonly Rect[]): ConcreteStrategy {
  if (rects.length < 2) return 'rows';
  const rows = scoreRows(rects);
  const cols = scoreRows(transposeAll(rects));
  if (rows.ok && cols.ok) {
    if (rows.clusters === 1) return 'rows';
    if (cols.clusters === 1) return 'columns';
    return 'grid';
  }
  if (rows.ok) return 'rows';
  if (cols.ok) return 'columns';
  return 'grid';
}

/** Run a concrete-or-auto strategy on rects. 'none' is identity; 'graph' falls back to auto. */
export function tidyRects(
  rects: readonly Rect[],
  strategy: TidyStrategy,
  opts: { columns?: number; gutter?: number } = {},
): Rect[] {
  if (strategy === 'none') return copyRects(rects);
  const s: ConcreteStrategy = strategy === 'auto' || strategy === 'graph' ? chooseStrategy(rects) : strategy;
  if (s === 'grid') return gridPackRects(rects, opts);
  return tidyAxisRects(rects, s);
}

// ---------------------------------------------------------------------------
// 7. Snap-to-grid normalise
// ---------------------------------------------------------------------------

/** Round positions and sizes to `step` world units. Non-zero sizes never collapse below one step. */
export function snapRects(rects: readonly Rect[], step: number): Rect[] {
  const out = copyRects(rects);
  if (!Number.isFinite(step) || step <= 0) return out;
  const snap = (v: number): number => Math.round(v / step) * step;
  for (const r of out) {
    r.x = snap(r.x);
    r.y = snap(r.y);
    r.w = r.w > 0 ? Math.max(step, snap(r.w)) : 0;
    r.h = r.h > 0 ? Math.max(step, snap(r.h)) : 0;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Planning: items -> moves (still pure)
// ---------------------------------------------------------------------------

function finiteRect(r: Rect): boolean {
  return Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h);
}

/**
 * Apply `op` to the usable items (not locked, not hidden, finite) and return
 * only the shapes that actually move by more than float noise. Locked and hidden
 * items neither move nor influence the layout.
 */
export function planTidy(items: readonly TidyItem[], op: TidyOp, opts: TidyOptions = {}): Move[] {
  const usable = items.filter((it) => !it.locked && !it.hidden && finiteRect(it.rect));
  if (usable.length === 0) return [];
  const rects = usable.map((it) => it.rect);
  const keyIdx = opts.keyId !== undefined ? usable.findIndex((it) => it.id === opts.keyId) : -1;
  const keyIndex = keyIdx >= 0 ? keyIdx : undefined;
  const layoutOpts = { columns: opts.columns, gutter: opts.gutter };

  let result: Rect[];
  switch (op.kind) {
    case 'align':
      result = alignRects(rects, op.edge, keyIndex);
      break;
    case 'distribute':
      result = distributeRects(rects, op.axis, op.mode);
      break;
    case 'match':
      result = matchSizeRects(rects, op.dim, op.target, keyIndex, opts.resizeAbout ?? 'center');
      break;
    case 'grid':
      result = gridPackRects(rects, layoutOpts);
      break;
    case 'tidy':
      result = tidyRects(rects, op.strategy, layoutOpts);
      break;
    case 'snap':
      result = snapRects(rects, op.step);
      break;
  }

  const moves: Move[] = [];
  for (let i = 0; i < usable.length; i++) {
    const item = usable[i] as TidyItem;
    const a = item.rect;
    const b = result[i] as Rect;
    if (!finiteRect(b)) continue; // never write NaN
    if (differs(a.x, b.x) || differs(a.y, b.y) || differs(a.w, b.w) || differs(a.h, b.h)) {
      moves.push({ id: item.id, x: b.x, y: b.y, w: b.w, h: b.h });
    }
  }
  return moves;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

const EDGE_LABEL: Record<AlignEdge, string> = {
  left: 'Align left',
  centerX: 'Align centres horizontally',
  right: 'Align right',
  top: 'Align top',
  centerY: 'Align centres vertically',
  bottom: 'Align bottom',
};

/** Human label for menus, the command palette and the undo entry. */
export function describeTidy(op: TidyOp): string {
  switch (op.kind) {
    case 'align':
      return EDGE_LABEL[op.edge];
    case 'distribute': {
      const dir = op.axis === 'horizontal' ? 'horizontally' : 'vertically';
      return op.mode === 'gaps' ? `Distribute ${dir} (equal gaps)` : `Distribute ${dir} (equal centres)`;
    }
    case 'match': {
      const what = op.dim === 'both' ? 'size' : op.dim;
      const to = op.target === 'key' ? 'key shape' : op.target;
      return `Match ${what} to ${to}`;
    }
    case 'grid':
      return 'Pack into grid';
    case 'tidy':
      switch (op.strategy) {
        case 'rows':
          return 'Tidy into rows';
        case 'columns':
          return 'Tidy into columns';
        case 'grid':
          return 'Tidy into grid';
        case 'graph':
          return 'Tidy as graph';
        case 'none':
          return 'No tidy';
        case 'auto':
          return 'Tidy up';
      }
      return 'Tidy up';
    case 'snap':
      return 'Snap to grid';
  }
}

// ---------------------------------------------------------------------------
// Apply layer
// ---------------------------------------------------------------------------

function compareShapes(a: Shape, b: Shape): number {
  if (a.index !== b.index) return a.index < b.index ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Run `op` over `ids` and commit it as ONE undo entry. Returns the number of
 * shapes moved or resized. When nothing moves, no transaction is made at all.
 *
 * Arrows are excluded from layout (their geometry is derived) and re-route via
 * installArrowSync. Descendants of a moved frame/group that are not themselves
 * selected are translated with it, since x/y are world coordinates.
 */
export function applyTidy(
  store: Store,
  history: History,
  ids: readonly ShapeId[],
  op: TidyOp,
  opts: TidyOptions = {},
): number {
  const seen = new Set<ShapeId>();
  const shapes: Shape[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const s = store.get(id);
    if (s && s.type !== 'arrow') shapes.push(s);
  }
  // Deterministic regardless of selection order: z-order, then id.
  shapes.sort(compareShapes);
  const items: TidyItem[] = shapes.map((s) => ({
    id: s.id,
    rect: shapeBounds(s),
    locked: s.locked,
    hidden: s.hidden,
  }));
  const moves = planTidy(items, op, opts);
  if (moves.length === 0) return 0;

  const before = new Map<ShapeId, Rect>(items.map((it) => [it.id, it.rect]));
  const label = opts.label ?? describeTidy(op);
  history.batch(label, () => {
    store.transact(label, (m) => {
      for (const mv of moves) {
        const old = before.get(mv.id) as Rect;
        const s = store.expect(mv.id);
        const dx = differs(mv.x, old.x) ? mv.x - old.x : 0;
        const dy = differs(mv.y, old.y) ? mv.y - old.y : 0;
        const dw = differs(mv.w, old.w) ? mv.w - old.w : 0;
        const dh = differs(mv.h, old.h) ? mv.h - old.h : 0;
        const patch: Partial<Shape> = {};
        if (dx !== 0) patch.x = s.x + dx;
        if (dy !== 0) patch.y = s.y + dy;
        if (dw !== 0) patch.w = Math.max(0, s.w + dw);
        if (dh !== 0) patch.h = Math.max(0, s.h + dh);
        if (dx !== 0 || dy !== 0) {
          for (const d of store.withDescendants(mv.id)) {
            if (d.id === mv.id || seen.has(d.id)) continue;
            m.update(d.id, { x: d.x + dx, y: d.y + dy });
          }
        }
        m.update(mv.id, patch);
      }
    });
  });
  return moves.length;
}

/**
 * Tidy the direct children of a frame. 'none' does nothing; 'graph' is owned by
 * layout/graph.ts, so here it falls back to auto.
 */
export function tidyFrame(store: Store, history: History, frameId: ShapeId, strategy: TidyStrategy): number {
  if (strategy === 'none') return 0;
  if (!store.get(frameId)) return 0;
  const ids = store.childrenOf(frameId).map((s) => s.id);
  return applyTidy(store, history, ids, { kind: 'tidy', strategy }, { label: 'Tidy frame' });
}
