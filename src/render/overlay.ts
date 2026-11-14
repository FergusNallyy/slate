/**
 * Overlay primitives — selection box, resize/rotate handles, marquee,
 * alignment guides, distance badges. Used by the select tool and snap guides
 * (Wave 2/3) to paint the `overlay` layer.
 *
 * Everything here draws in SCREEN space: 1 local unit == 1 CSS px, origin at
 * the viewport's top-left corner, no rotation — so a handle is the same
 * number of pixels wide whether you're zoomed out 1000x or in 1000x. World
 * geometry (a shape's box, a snap point) is projected to that screen space
 * with the same float64-reduce-then-scale discipline as renderer.ts: subtract
 * view.originX/Y in JS first, THEN scale, so projecting a point a billion
 * units from the origin is exactly as precise as projecting one at the
 * origin.
 *
 * Deliberately dependency-light: only core/types and backends/types.
 */

import type { Rect, Vec, ViewState } from '@/core/types';
import type { Painter, TextRun } from '@/render/backends/types';

// ---------------------------------------------------------------------------
// Constants other modules (the select tool, hit-testing for handles) share.
// ---------------------------------------------------------------------------

/** Side length of a resize handle square, in CSS px. */
export const HANDLE_PX = 8;
/** Stroke width of handle outlines, in CSS px. */
export const HANDLE_STROKE_PX = 1.5;
/** How far above the shape's top-centre the rotate handle floats, in CSS px. */
export const ROTATE_HANDLE_OFFSET_PX = 24;
/** Radius of the rotate handle's circle, in CSS px. */
export const ROTATE_HANDLE_RADIUS_PX = 5;

export const SELECTION_COLOR = '#4C8DFF';
export const GUIDE_COLOR = '#FF4C9B';
export const HANDLE_FILL = '#ffffff';

export type HandleId = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

// ---------------------------------------------------------------------------
// Projection helpers
// ---------------------------------------------------------------------------

/** World point -> screen CSS px, viewport-relative. Float64 all the way. */
function worldToScreenCss(view: ViewState, x: number, y: number): Vec {
  return {
    x: (x - view.originX) * view.scale / view.dpr,
    y: (y - view.originY) * view.scale / view.dpr,
  };
}

/**
 * Identity-ish screen-space transform: local units become CSS px, anchored at
 * the viewport's own (0,0) corner. Used for anything whose position is
 * already expressed in screen/pointer coordinates (the marquee rect).
 */
function beginScreenSpace(p: Painter, view: ViewState): void {
  p.setTransform(0, 0, 0, view.dpr);
}

/**
 * Screen-space transform anchored at a WORLD point instead of the viewport
 * corner, with an optional rotation — for drawing a fixed-CSS-px-sized thing
 * (a handle) at a position that must track a rotated, zoomed shape.
 */
function beginScreenSpaceAt(p: Painter, view: ViewState, worldX: number, worldY: number, rotation = 0): void {
  const tx = (worldX - view.originX) * view.scale;
  const ty = (worldY - view.originY) * view.scale;
  p.setTransform(tx, ty, rotation, view.dpr);
}

function handlePositions(box: Rect, rotation: number): Record<HandleId, Vec> {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const hw = box.w / 2;
  const hh = box.h / 2;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const pt = (lx: number, ly: number): Vec => ({
    x: cx + cos * lx - sin * ly,
    y: cy + sin * lx + cos * ly,
  });
  return {
    nw: pt(-hw, -hh),
    n: pt(0, -hh),
    ne: pt(hw, -hh),
    w: pt(-hw, 0),
    e: pt(hw, 0),
    sw: pt(-hw, hh),
    s: pt(0, hh),
    se: pt(hw, hh),
  };
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/**
 * Outline of a selected shape's box. Drawn in the shape's own rotated/scaled
 * frame (so it tracks the shape exactly) but with a constant-CSS-px stroke
 * width, since a selection outline reading as "2px" shouldn't get fatter as
 * you zoom in.
 */
export function drawSelectionBox(
  p: Painter,
  view: ViewState,
  worldBox: Rect,
  rotation = 0,
  color: string = SELECTION_COLOR,
  strokePx = 1.5,
): void {
  beginScreenSpaceAt(p, view, worldBox.x + worldBox.w / 2, worldBox.y + worldBox.h / 2, rotation);
  const halfW = (worldBox.w * view.scale) / view.dpr / 2;
  const halfH = (worldBox.h * view.scale) / view.dpr / 2;
  p.beginPath();
  p.rect(-halfW, -halfH, halfW * 2, halfH * 2);
  p.stroke(color, { width: strokePx, dash: null });
}

/**
 * The 8 resize handles around `worldBox`. Handles stay axis-aligned to the
 * screen (they do not spin with the shape) — a common editor convention that
 * keeps the drag affordance legible at any rotation.
 */
export function drawResizeHandles(
  p: Painter,
  view: ViewState,
  worldBox: Rect,
  rotation = 0,
  color: string = SELECTION_COLOR,
): void {
  const positions = handlePositions(worldBox, rotation);
  beginScreenSpace(p, view);
  const half = HANDLE_PX / 2;
  for (const key of Object.keys(positions) as HandleId[]) {
    const world = positions[key];
    const screen = worldToScreenCss(view, world.x, world.y);
    p.beginPath();
    p.rect(screen.x - half, screen.y - half, HANDLE_PX, HANDLE_PX);
    p.fill(HANDLE_FILL);
    p.stroke(color, { width: HANDLE_STROKE_PX, dash: null });
  }
}

/**
 * The rotate handle: a small circle floating above the box's top-centre, with
 * a thin connecting line, offset in the box's own (rotated) "up" direction so
 * it stays sensible as the shape spins.
 */
export function drawRotateHandle(
  p: Painter,
  view: ViewState,
  worldBox: Rect,
  rotation = 0,
  color: string = SELECTION_COLOR,
): void {
  const n = handlePositions(worldBox, rotation).n;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const upX = -sin;
  const upY = -cos;
  const cssToWorld = view.dpr / view.scale;
  const offsetWorld = ROTATE_HANDLE_OFFSET_PX * cssToWorld;
  const handleWorld: Vec = { x: n.x + upX * offsetWorld, y: n.y + upY * offsetWorld };

  beginScreenSpace(p, view);
  const nScreen = worldToScreenCss(view, n.x, n.y);
  const hScreen = worldToScreenCss(view, handleWorld.x, handleWorld.y);

  p.beginPath();
  p.moveTo(nScreen.x, nScreen.y);
  p.lineTo(hScreen.x, hScreen.y);
  p.stroke(color, { width: 1, dash: null });

  p.beginPath();
  p.arc(hScreen.x, hScreen.y, ROTATE_HANDLE_RADIUS_PX, 0, Math.PI * 2);
  p.fill(HANDLE_FILL);
  p.stroke(color, { width: HANDLE_STROKE_PX, dash: null });
}

/**
 * Drag-select rectangle. `box` is already in screen/pointer space (CSS px,
 * viewport-relative) since a marquee follows the raw pointer and has no world
 * position of its own until the drag ends.
 */
export function drawMarquee(p: Painter, view: ViewState, box: Rect, color: string = SELECTION_COLOR): void {
  beginScreenSpace(p, view);
  p.beginPath();
  p.rect(box.x, box.y, box.w, box.h);
  p.fill(hexWithAlpha(color, 0.08));
  p.stroke(color, { width: 1, dash: null });
}

/** A dashed snap/alignment guide line between two world points. */
export function drawAlignmentGuide(
  p: Painter,
  view: ViewState,
  worldA: Vec,
  worldB: Vec,
  color: string = GUIDE_COLOR,
): void {
  beginScreenSpace(p, view);
  const a = worldToScreenCss(view, worldA.x, worldA.y);
  const b = worldToScreenCss(view, worldB.x, worldB.y);
  p.beginPath();
  p.moveTo(a.x, a.y);
  p.lineTo(b.x, b.y);
  p.stroke(color, { width: 1, dash: [4, 4] });
}

/** A small pill label (e.g. a snap distance) centred at a world point. */
export function drawDistanceBadge(
  p: Painter,
  view: ViewState,
  worldPos: Vec,
  text: string,
  color: string = GUIDE_COLOR,
): void {
  beginScreenSpace(p, view);
  const pos = worldToScreenCss(view, worldPos.x, worldPos.y);
  const run: TextRun = {
    text,
    font: 'mono',
    size: 11,
    bold: false,
    italic: false,
    align: 'center',
    maxWidth: null,
    lineHeight: 1.2,
  };
  const metrics = p.measureText(run);
  const padX = 5;
  const padY = 3;
  const w = metrics.w + padX * 2;
  const h = metrics.h + padY * 2;

  p.beginPath();
  p.roundRect(pos.x - w / 2, pos.y - h / 2, w, h, h / 2);
  p.fill(color);
  p.drawText(run, pos.x, pos.y - metrics.h / 2, '#ffffff');
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

/** `#rrggbb` -> `#rrggbbaa`. Used for the marquee's translucent fill. */
function hexWithAlpha(hex: string, alpha: number): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return hex;
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, '0');
  return hex + a;
}
