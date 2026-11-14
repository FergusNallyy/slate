/**
 * Canvas background — none / grid / dots / lines / isometric.
 *
 * The hard part is level of detail. A fixed step either disappears when zoomed
 * out or turns into moire; both look broken on an infinite canvas. So:
 *
 *  - Walk the step through a 1-2-5 decade sequence (…, 1, 2, 5, 10, 20, 50, …)
 *    and pick the finest step whose on-screen spacing is at least MIN_PX.
 *  - Draw TWO levels: that fine step, faded in by alpha as its spacing grows
 *    from MIN_PX to FULL_PX, and the next coarser step at full strength. As you
 *    zoom, the fine grid materialises gradually and then becomes the coarse one
 *    — a cross-fade rather than a pop, which doubles as major/minor emphasis.
 *  - Draw in device space from view.origin — one pass across the viewport, never
 *    per-world-cell iteration, so cost is O(viewport) and independent of how far
 *    out the camera is. Iterating world cells would hang at cx = 1e9.
 *  - Batch: every line of a level goes into ONE path with one stroke, and every
 *    dot into one path with one fill. Two levels means at most six draw calls
 *    per frame, not one per primitive.
 *
 * UNITS — the thing that bites here. ViewState.scale is DEVICE px per world
 * unit (it folds in dpr), while ViewState.vw/vh are CSS px. MIN_PX and FULL_PX
 * are CSS px so the grid looks identical at any display scaling. Hence
 * `cssScale = view.scale / view.dpr` for every threshold decision, and
 * `dw/dh = vw/vh * dpr` for the device-space drawing bounds.
 */

import type { BackgroundStyle, ViewState } from '@/core/types';
import type { ColorResolver, Painter } from '@/render/backends/types';

/** Finest on-screen spacing, CSS px, before the next decade takes over. */
export const MIN_PX = 8;
/** Spacing at which a level reaches full strength. */
export const FULL_PX = 24;

export interface BackgroundContext {
  view: ViewState;
  resolve: ColorResolver;
  /** True when the dark theme is active; patterns lighten instead of darken. */
  dark: boolean;
}

/** The 1-2-5 decade sequence for grid spacing. */
const SEQUENCE = [1, 2, 5] as const;

/**
 * Defensive caps. With MIN_PX enforced these should be unreachable, but a bad
 * step or scale must degrade to a sparse grid rather than freeze the frame.
 *
 * MAX_DOTS is a TOTAL, not a per-axis bound: capping nx and ny at MAX_LINES
 * each still permits 4000 x 4000 = 16M primitives, which locks the main thread
 * hard enough that the tab cannot even reload. A cap that doesn't bound the
 * actual work isn't a cap.
 *
 * MIN_SPACING_PX is the real backstop. Anything finer than this is invisible
 * anyway, so refusing to draw it costs nothing and makes a runaway impossible.
 */
const MAX_LINES = 4000;
const MAX_DOTS = 40000;
const MIN_SPACING_PX = 2;

let warnedSpacing = false;
function reportBadSpacing(where: string, spacing: number): void {
  if (warnedSpacing) return;
  warnedSpacing = true;
  console.warn(
    `[background] ${where}: spacing ${spacing.toFixed(4)} device px is below the ` +
      `${MIN_SPACING_PX}px floor; skipping this level. This should be impossible given ` +
      `effectiveStep's MIN_PX guarantee — if you are seeing it, that guarantee is broken.`
  );
}

const TAU = Math.PI * 2;
/** Isometric lines sit at +/- 30 degrees. */
const ISO_SLOPE = Math.tan(Math.PI / 6);
const ISO_COS = Math.cos(Math.PI / 6);

/**
 * The grid step currently in force, in world units — snap.ts and tidy.ts use
 * this so "snap to grid" always means the grid you can actually see.
 *
 * `scale` is CSS px per world unit (i.e. view.scale / view.dpr).
 * Returns the finest step on the board's 1-2-5 ladder whose on-screen spacing
 * is at least MIN_PX.
 */
export function effectiveStep(style: BackgroundStyle, scale: number): number {
  const base = style.step;
  if (!(base > 0) || !(scale > 0) || !Number.isFinite(scale)) return base;

  // Solve for the needed spacing directly rather than scanning a fixed window
  // of decades: at scale 1e-7 the answer is ~1e9 world units, which no bounded
  // scan starting from `base` would ever reach.
  const needed = MIN_PX / scale;
  // Both branches must end up with step * scale >= MIN_PX. Going coarser means
  // rounding the multiplier UP; going finer means rounding the DIVISOR DOWN.
  // Rounding the divisor up instead would undershoot the floor — which is the
  // whole bug this floor exists to prevent.
  if (needed <= base) return base / ladderAtMost(base / needed);
  return base * ladderAtLeast(needed / base);
}

/** Smallest 1-2-5-ladder multiplier >= v (1, 2, 5, 10, 20, 50, …). */
function ladderAtLeast(v: number): number {
  if (!(v > 1)) return 1;
  const d = Math.floor(Math.log10(v));
  const magnitude = Math.pow(10, d);
  for (const s of SEQUENCE) {
    const cand = s * magnitude;
    if (cand >= v - 1e-12) return cand;
  }
  return 10 * magnitude;
}

/** Largest 1-2-5-ladder multiplier <= v, never below 1. */
function ladderAtMost(v: number): number {
  if (!(v > 1)) return 1;
  const d = Math.floor(Math.log10(v));
  const magnitude = Math.pow(10, d);
  let best = magnitude;
  for (const s of SEQUENCE) {
    const cand = s * magnitude;
    if (cand <= v + 1e-12) best = cand;
  }
  return best;
}

/** Next coarser step on the 1-2-5 ladder, relative to the board's base step. */
function coarserStep(step: number): number {
  const d = Math.floor(Math.log10(step));
  const magnitude = Math.pow(10, d);
  const norm = step / magnitude;
  if (norm < 1.5) return 2 * magnitude;
  if (norm < 3.5) return 5 * magnitude;
  return 10 * magnitude;
}

/** 0 at MIN_PX, ramping to 1 at FULL_PX. */
function fadeFor(spacingCssPx: number): number {
  if (spacingCssPx <= MIN_PX) return 0;
  if (spacingCssPx >= FULL_PX) return 1;
  return (spacingCssPx - MIN_PX) / (FULL_PX - MIN_PX);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// ---------------------------------------------------------------------------
// Level drawing. Each function emits ONE batched path.
// ---------------------------------------------------------------------------

interface Geom {
  /** Device px per world unit. */
  scale: number;
  originX: number;
  originY: number;
  /** Viewport in device px. */
  dw: number;
  dh: number;
}

/**
 * Device offset of the first gridline at or after the edge, plus its spacing.
 * Index arithmetic rather than repeated addition, so positions stay exact when
 * the camera is a billion units from the origin.
 */
function firstLine(origin: number, step: number, scale: number): { first: number; spacing: number } {
  const i0 = Math.ceil(origin / step);
  return { first: (i0 * step - origin) * scale, spacing: step * scale };
}

function strokeVerticals(p: Painter, g: Geom, step: number, color: string, alpha: number): void {
  if (alpha <= 0) return;
  const { first, spacing } = firstLine(g.originX, step, g.scale);
  if (!(spacing > 0)) return;
  if (spacing < MIN_SPACING_PX) return reportBadSpacing('verticals', spacing);
  const count = Math.min(Math.ceil((g.dw - first) / spacing) + 1, MAX_LINES);
  if (count <= 0) return;

  p.setAlpha(alpha);
  p.beginPath();
  for (let i = 0; i < count; i += 1) {
    const x = first + i * spacing;
    if (x < -1 || x > g.dw + 1) continue;
    p.moveTo(x, 0);
    p.lineTo(x, g.dh);
  }
  p.stroke(color, { width: 1 });
}

function strokeHorizontals(p: Painter, g: Geom, step: number, color: string, alpha: number): void {
  if (alpha <= 0) return;
  const { first, spacing } = firstLine(g.originY, step, g.scale);
  if (!(spacing > 0)) return;
  if (spacing < MIN_SPACING_PX) return reportBadSpacing('horizontals', spacing);
  const count = Math.min(Math.ceil((g.dh - first) / spacing) + 1, MAX_LINES);
  if (count <= 0) return;

  p.setAlpha(alpha);
  p.beginPath();
  for (let i = 0; i < count; i += 1) {
    const y = first + i * spacing;
    if (y < -1 || y > g.dh + 1) continue;
    p.moveTo(0, y);
    p.lineTo(g.dw, y);
  }
  p.stroke(color, { width: 1 });
}

function fillDots(p: Painter, g: Geom, step: number, color: string, alpha: number, radius: number): void {
  if (alpha <= 0) return;
  const cols = firstLine(g.originX, step, g.scale);
  const rows = firstLine(g.originY, step, g.scale);
  if (!(cols.spacing > 0) || !(rows.spacing > 0)) return;
  if (cols.spacing < MIN_SPACING_PX || rows.spacing < MIN_SPACING_PX) {
    return reportBadSpacing('dots', Math.min(cols.spacing, rows.spacing));
  }

  const nx = Math.min(Math.ceil((g.dw - cols.first) / cols.spacing) + 1, MAX_LINES);
  const ny = Math.min(Math.ceil((g.dh - rows.first) / rows.spacing) + 1, MAX_LINES);
  if (nx <= 0 || ny <= 0) return;
  // Total budget, not per-axis: nx and ny are each bounded, but their PRODUCT
  // is what actually gets drawn.
  if (nx * ny > MAX_DOTS) return reportBadSpacing('dots (budget)', Math.min(cols.spacing, rows.spacing));

  p.setAlpha(alpha);
  p.beginPath();
  for (let i = 0; i < nx; i += 1) {
    const x = cols.first + i * cols.spacing;
    if (x < -radius || x > g.dw + radius) continue;
    for (let j = 0; j < ny; j += 1) {
      const y = rows.first + j * rows.spacing;
      if (y < -radius || y > g.dh + radius) continue;
      // moveTo opens a fresh subpath, so the dots stay separate circles rather
      // than being chained together by connecting lines.
      p.moveTo(x + radius, y);
      p.arc(x, y, radius, 0, TAU);
    }
  }
  p.fill(color);
}

function strokeDiagonals(p: Painter, g: Geom, step: number, color: string, alpha: number, sign: 1 | -1): void {
  if (alpha <= 0) return;
  // Lines sit `step` apart perpendicular to their direction, which is
  // step / cos(30 deg) apart measured along x.
  const spacing = (step * g.scale) / ISO_COS;
  if (!(spacing > 0)) return;
  if (spacing < MIN_SPACING_PX) return reportBadSpacing('diagonals', spacing);

  // A line entering at (x0, 0) exits the bottom at x0 + sign * dh / slope, so
  // start far enough off-screen that lines entering through the sides show up.
  const run = g.dh / ISO_SLOPE;
  const from = sign === 1 ? -run : 0;
  const to = sign === 1 ? g.dw : g.dw + run;
  const i0 = Math.ceil(from / spacing);
  const count = Math.min(Math.ceil((to - i0 * spacing) / spacing) + 1, MAX_LINES);
  if (count <= 0) return;

  p.setAlpha(alpha);
  p.beginPath();
  for (let i = 0; i < count; i += 1) {
    const x0 = (i0 + i) * spacing;
    p.moveTo(x0, 0);
    p.lineTo(x0 + sign * run, g.dh);
  }
  p.stroke(color, { width: 1 });
}

// ---------------------------------------------------------------------------

export function drawBackground(style: BackgroundStyle, p: Painter, ctx: BackgroundContext): void {
  if (style.kind === 'none') return;

  const { view, resolve, dark } = ctx;
  const dpr = view.dpr || 1;
  const cssScale = view.scale / dpr;
  if (!(cssScale > 0) || !Number.isFinite(cssScale)) return;

  const fine = effectiveStep(style, cssScale);
  if (!(fine > 0) || !Number.isFinite(fine)) return;
  const coarse = coarserStep(fine);

  // The fine level fades in as it earns the room; the coarse level anchors the
  // grid at full strength. Together they read as minor/major.
  const fineFade = fadeFor(fine * cssScale);
  // Dark surfaces need less ink to read than light ones.
  const base = (dark ? 0.5 : 0.42) * clamp01(style.contrast);
  const coarseAlpha = base;
  const fineAlpha = base * 0.45 * fineFade;

  const color = resolve('t:grid');
  const g: Geom = {
    scale: view.scale,
    originX: view.originX,
    originY: view.originY,
    dw: view.dw,
    dh: view.dh,
  };

  // Device space: identity transform, positions computed from view.origin.
  p.save();
  p.setTransform(0, 0, 0, 1);

  switch (style.kind) {
    case 'grid':
      strokeVerticals(p, g, fine, color, fineAlpha);
      strokeHorizontals(p, g, fine, color, fineAlpha);
      strokeVerticals(p, g, coarse, color, coarseAlpha);
      strokeHorizontals(p, g, coarse, color, coarseAlpha);
      break;

    case 'dots':
      fillDots(p, g, fine, color, fineAlpha, 1 * dpr);
      fillDots(p, g, coarse, color, coarseAlpha, 1.25 * dpr);
      break;

    case 'lines':
      strokeHorizontals(p, g, fine, color, fineAlpha);
      strokeHorizontals(p, g, coarse, color, coarseAlpha);
      break;

    case 'iso':
      strokeVerticals(p, g, fine, color, fineAlpha);
      strokeDiagonals(p, g, fine, color, fineAlpha, 1);
      strokeDiagonals(p, g, fine, color, fineAlpha, -1);
      strokeVerticals(p, g, coarse, color, coarseAlpha);
      strokeDiagonals(p, g, coarse, color, coarseAlpha, 1);
      strokeDiagonals(p, g, coarse, color, coarseAlpha, -1);
      break;
  }

  p.setAlpha(1);
  p.restore();
}
