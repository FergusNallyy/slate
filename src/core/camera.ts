/**
 * Camera — camera-relative float64 transforms with zoom epochs.
 *
 * STUB. Owned by the `geometry` agent. Signatures are frozen; fill in bodies.
 *
 * The whole point of this module is that NOTHING else in the app ever has to
 * think about floating-point precision. Two mechanisms:
 *
 *  1. Camera-relative rendering. `toView()` reduces world coords against the
 *     camera origin in float64 and only then scales, so the numbers a renderer
 *     sees stay viewport-sized no matter how far out the board extends.
 *  2. Zoom epochs. Scale lives as mantissa x 10^decade with 1 <= mantissa < 10,
 *     renormalised on every change, so zoom never becomes one huge drifting
 *     float.
 *
 * Together these must survive the precision test in the plan: a shape at ~1e9
 * world units, zoomed to ~1e6x, with rock-steady edges and sub-pixel-exact
 * screen<->world round-trips.
 */

import type { Camera, Rect, Vec, ViewState } from '@/core/types';

/** Hard stops. Past these, float64 itself starts to creak. */
export const MIN_SCALE = 1e-7;
export const MAX_SCALE = 1e7;

/** Default margin (CSS px) used for ViewState.visible / visibleRect(). */
const DEFAULT_VISIBLE_MARGIN = 128;

function clampLocal(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

/**
 * Split a raw scale into mantissa x 10^decade with 1 <= mantissa < 10. This is
 * the one place float rounding in `Math.log10` could push mantissa just
 * outside [1, 10) — the two correction branches below exist because that
 * happens in practice (e.g. scale = 1000 can yield log10 = 2.9999999999996).
 */
function normalizeScale(scale: number): { mantissa: number; decade: number } {
  const clamped = clampLocal(Math.abs(scale) || MIN_SCALE, MIN_SCALE, MAX_SCALE);
  let decade = Math.floor(Math.log10(clamped));
  let mantissa = clamped / Math.pow(10, decade);
  if (mantissa < 1) {
    mantissa *= 10;
    decade -= 1;
  } else if (mantissa >= 10) {
    mantissa /= 10;
    decade += 1;
  }
  return { mantissa, decade };
}

export function createCamera(cx = 0, cy = 0, scale = 1): Camera {
  return { cx, cy, ...normalizeScale(scale) };
}

/** mantissa x 10^decade, as a plain number. Cheap; safe to call per frame. */
export function scaleOf(cam: Camera): number {
  return cam.mantissa * Math.pow(10, cam.decade);
}

/** Returns a new camera at `scale`, renormalised into (mantissa, decade). */
export function withScale(cam: Camera, scale: number): Camera {
  return { ...cam, ...normalizeScale(scale) };
}

/** Build the per-frame ViewState handed to renderer backends. */
export function toView(cam: Camera, vw: number, vh: number, dpr: number): ViewState {
  const scale = scaleOf(cam);
  const originX = cam.cx - vw / 2 / scale;
  const originY = cam.cy - vh / 2 / scale;
  return {
    originX,
    originY,
    // Device px per world unit: renderers multiply camera-relative world
    // deltas by this directly, so dpr must already be folded in here.
    scale: scale * dpr,
    vw,
    vh,
    dw: vw * dpr,
    dh: vh * dpr,
    dpr,
    visible: visibleRect(cam, vw, vh),
  };
}

/** Screen CSS px (viewport-relative) -> world. */
export function screenToWorld(cam: Camera, vw: number, vh: number, p: Vec): Vec {
  const scale = scaleOf(cam);
  return {
    x: cam.cx + (p.x - vw / 2) / scale,
    y: cam.cy + (p.y - vh / 2) / scale,
  };
}

/** World -> screen CSS px (viewport-relative). */
export function worldToScreen(cam: Camera, vw: number, vh: number, p: Vec): Vec {
  const scale = scaleOf(cam);
  return {
    x: (p.x - cam.cx) * scale + vw / 2,
    y: (p.y - cam.cy) * scale + vh / 2,
  };
}

/**
 * Pan by a screen-space delta in CSS px. Convention: (dx, dy) is how far the
 * content should appear to slide on screen (drag-to-pan), so the camera
 * centre moves by the opposite world-space delta.
 */
export function panByScreen(cam: Camera, vw: number, vh: number, dx: number, dy: number): Camera {
  void vw;
  void vh;
  const scale = scaleOf(cam);
  return { ...cam, cx: cam.cx - dx / scale, cy: cam.cy - dy / scale };
}

/**
 * Zoom by `factor` keeping the world point under `anchor` (screen CSS px)
 * fixed. This is the wheel-zoom-at-cursor primitive; it must be exactly
 * invertible so zooming in and back out returns to the same camera.
 *
 * Implemented as a direct (non-incremental) recomputation of cx/cy from the
 * anchor's world position rather than nudging cx/cy by a delta — that is what
 * keeps zoomAt(zoomAt(cam, ..., k), ..., 1/k) exact to float64 precision
 * instead of accumulating drift.
 */
export function zoomAt(cam: Camera, vw: number, vh: number, anchor: Vec, factor: number): Camera {
  const worldAnchor = screenToWorld(cam, vw, vh, anchor);
  const newScale = clampLocal(scaleOf(cam) * factor, MIN_SCALE, MAX_SCALE);
  const { mantissa, decade } = normalizeScale(newScale);
  const actualScale = mantissa * Math.pow(10, decade);
  const cx = worldAnchor.x - (anchor.x - vw / 2) / actualScale;
  const cy = worldAnchor.y - (anchor.y - vh / 2) / actualScale;
  return { cx, cy, mantissa, decade };
}

/** Camera that fits `box` with `padding` CSS px of margin. */
export function fitTo(box: Rect, vw: number, vh: number, padding = 48): Camera {
  const availW = Math.max(vw - 2 * padding, 1e-6);
  const availH = Math.max(vh - 2 * padding, 1e-6);

  let scale: number;
  if (box.w <= 0 && box.h <= 0) {
    scale = 1;
  } else {
    const sx = box.w > 0 ? availW / box.w : Infinity;
    const sy = box.h > 0 ? availH / box.h : Infinity;
    scale = Math.min(sx, sy);
    if (!Number.isFinite(scale) || scale <= 0) scale = 1;
  }
  scale = clampLocal(scale, MIN_SCALE, MAX_SCALE);

  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  return createCamera(cx, cy, scale);
}

/** World rect currently visible, inflated by `margin` CSS px. */
export function visibleRect(cam: Camera, vw: number, vh: number, margin = DEFAULT_VISIBLE_MARGIN): Rect {
  const scale = scaleOf(cam);
  const halfW = vw / 2 / scale + margin / scale;
  const halfH = vh / 2 / scale + margin / scale;
  return { x: cam.cx - halfW, y: cam.cy - halfH, w: halfW * 2, h: halfH * 2 };
}

/** Equality used to decide whether a frame needs redrawing at all. */
export function cameraEquals(a: Camera, b: Camera): boolean {
  return a.cx === b.cx && a.cy === b.cy && a.mantissa === b.mantissa && a.decade === b.decade;
}
