import { describe, it, expect } from 'vitest';
import type { Vec } from '@/core/types';
import {
  createCamera,
  scaleOf,
  withScale,
  toView,
  screenToWorld,
  worldToScreen,
  panByScreen,
  zoomAt,
  fitTo,
  visibleRect,
  cameraEquals,
  MIN_SCALE,
  MAX_SCALE,
} from './camera';

function relErr(a: number, b: number): number {
  const denom = Math.max(Math.abs(a), Math.abs(b), 1);
  return Math.abs(a - b) / denom;
}

describe('scaleOf / withScale normalization', () => {
  const scales = [1, 10, 100, 999, 1000, 0.5, 0.001, 1e6, 1e-6, 3.14159, 7, 1e7, 1e-7];

  it('keeps mantissa in [1, 10) for a range of scales', () => {
    for (const s of scales) {
      const cam = createCamera(0, 0, s);
      expect(cam.mantissa).toBeGreaterThanOrEqual(1);
      expect(cam.mantissa).toBeLessThan(10);
    }
  });

  it('round-trips scale through normalization to near machine precision', () => {
    for (const s of scales) {
      const cam = createCamera(0, 0, s);
      expect(relErr(scaleOf(cam), s)).toBeLessThan(1e-12);
    }
  });

  it('withScale renormalizes without disturbing cx/cy', () => {
    const cam = createCamera(42, -17, 1);
    const next = withScale(cam, 1e6);
    expect(next.cx).toBe(42);
    expect(next.cy).toBe(-17);
    expect(relErr(scaleOf(next), 1e6)).toBeLessThan(1e-12);
  });

  it('a power of ten does not push mantissa to 10 or above', () => {
    // 1000 is a classic case where Math.log10 rounds down to 2.9999999999996
    const cam = createCamera(0, 0, 1000);
    expect(cam.mantissa).toBeGreaterThanOrEqual(1);
    expect(cam.mantissa).toBeLessThan(10);
    expect(relErr(scaleOf(cam), 1000)).toBeLessThan(1e-9);
  });

  it('clamps scale to [MIN_SCALE, MAX_SCALE]', () => {
    const tooSmall = createCamera(0, 0, 1e-20);
    const tooBig = createCamera(0, 0, 1e20);
    expect(scaleOf(tooSmall)).toBeCloseTo(MIN_SCALE, 10);
    expect(scaleOf(tooBig)).toBeCloseTo(MAX_SCALE, -3);
  });
});

describe('precision at extreme offsets (cx=1e9, scale=1e6)', () => {
  const cx = 1e9;
  const cy = -1e9;
  const scale = 1e6;
  const vw = 1920;
  const vh = 1080;

  it('screenToWorld <-> worldToScreen round-trips to sub-pixel accuracy', () => {
    // screenToWorld necessarily materialises an absolute world coordinate
    // (cx + delta/scale) near 1e9. Float64 near that magnitude only has
    // ~2.4e-7 world-unit resolution, which (once re-multiplied by a 1e6
    // scale) bounds achievable round-trip error at roughly 0.1-0.2 screen
    // px — this is the float64 noise floor the camera/zoom-epoch design is
    // built around, not something any screenToWorld/worldToScreen pairing
    // can beat. "Sub-pixel" here means comfortably under 1px, not bit-exact.
    const cam = createCamera(cx, cy, scale);
    const screenPts: Array<[number, number]> = [
      [0, 0],
      [960, 540],
      [1920, 1080],
      [123.456, 789.012],
    ];
    for (const [sx, sy] of screenPts) {
      const world = screenToWorld(cam, vw, vh, { x: sx, y: sy });
      const back = worldToScreen(cam, vw, vh, world);
      expect(Math.abs(back.x - sx)).toBeLessThan(0.5);
      expect(Math.abs(back.y - sy)).toBeLessThan(0.5);
    }
  });

  it('worldToScreen <-> screenToWorld round-trips with tiny relative error', () => {
    const cam = createCamera(cx, cy, scale);
    const worldPts: Vec[] = [
      { x: cx, y: cy },
      { x: cx + 0.001, y: cy - 0.002 },
      { x: cx + 500, y: cy + 500 },
    ];
    for (const w of worldPts) {
      const screen = worldToScreen(cam, vw, vh, w);
      const back = screenToWorld(cam, vw, vh, screen);
      expect(relErr(back.x, w.x)).toBeLessThan(1e-9);
      expect(relErr(back.y, w.y)).toBeLessThan(1e-9);
    }
  });

  it('toView reduces against the camera origin in float64 before scaling', () => {
    const cam = createCamera(cx, cy, scale);
    const view = toView(cam, vw, vh, 1);
    // originX/originY must be the actual world-space top-left corner, not
    // some already-scaled/garbled number.
    expect(relErr(view.originX, cx - vw / 2 / scale)).toBeLessThan(1e-12);
    expect(relErr(view.originY, cy - vh / 2 / scale)).toBeLessThan(1e-12);
    // A world point near the camera, once reduced against originX/Y, stays
    // viewport-sized (not ~1e9) before multiplying by scale.
    const relX = (cx - view.originX) * view.scale;
    expect(Number.isFinite(relX)).toBe(true);
    expect(Math.abs(relX)).toBeLessThan(1e7);
  });

  it('zoomAt is exactly invertible: zoom in then back out returns the same camera', () => {
    const cam = createCamera(cx, cy, scale);
    const anchor: Vec = { x: 700, y: 300 };
    const factor = 2.5;

    const zoomedIn = zoomAt(cam, vw, vh, anchor, factor);
    const zoomedBack = zoomAt(zoomedIn, vw, vh, anchor, 1 / factor);

    expect(relErr(zoomedBack.cx, cam.cx)).toBeLessThan(1e-9);
    expect(relErr(zoomedBack.cy, cam.cy)).toBeLessThan(1e-9);
    expect(relErr(scaleOf(zoomedBack), scaleOf(cam))).toBeLessThan(1e-9);
  });

  it('zoomAt keeps the world point under the anchor fixed', () => {
    const cam = createCamera(cx, cy, scale);
    const anchor: Vec = { x: 400, y: 900 };
    const worldBefore = screenToWorld(cam, vw, vh, anchor);

    const zoomed = zoomAt(cam, vw, vh, anchor, 4);
    const worldAfter = screenToWorld(zoomed, vw, vh, anchor);

    expect(relErr(worldAfter.x, worldBefore.x)).toBeLessThan(1e-9);
    expect(relErr(worldAfter.y, worldBefore.y)).toBeLessThan(1e-9);
  });

  it('zoomAt invertibility also holds at a more pedestrian scale', () => {
    const cam = createCamera(123.45, -678.9, 1);
    const anchor: Vec = { x: 50, y: 50 };
    const zoomedIn = zoomAt(cam, vw, vh, anchor, 1.37);
    const zoomedBack = zoomAt(zoomedIn, vw, vh, anchor, 1 / 1.37);
    expect(relErr(zoomedBack.cx, cam.cx)).toBeLessThan(1e-9);
    expect(relErr(zoomedBack.cy, cam.cy)).toBeLessThan(1e-9);
    expect(relErr(scaleOf(zoomedBack), scaleOf(cam))).toBeLessThan(1e-9);
  });
});

describe('panByScreen', () => {
  it('is invertible', () => {
    const cam = createCamera(1e9, 1e9, 1e3);
    const panned = panByScreen(cam, 1920, 1080, 123, -45);
    const back = panByScreen(panned, 1920, 1080, -123, 45);
    expect(relErr(back.cx, cam.cx)).toBeLessThan(1e-9);
    expect(relErr(back.cy, cam.cy)).toBeLessThan(1e-9);
  });

  it('moves the camera opposite to a positive screen delta (drag-to-pan)', () => {
    const cam = createCamera(0, 0, 1);
    const panned = panByScreen(cam, 1920, 1080, 100, 0);
    expect(panned.cx).toBeLessThan(cam.cx);
  });
});

describe('fitTo', () => {
  it('produces a scale that fits the box within the padded viewport', () => {
    const box = { x: 100, y: 100, w: 400, h: 200 };
    const vw = 800;
    const vh = 600;
    const padding = 48;
    const cam = fitTo(box, vw, vh, padding);
    const scale = scaleOf(cam);

    expect(box.w * scale).toBeLessThanOrEqual(vw - 2 * padding + 1e-6);
    expect(box.h * scale).toBeLessThanOrEqual(vh - 2 * padding + 1e-6);
    // Should be a tight fit on at least one axis.
    const fitsWidthTightly = Math.abs(box.w * scale - (vw - 2 * padding)) < 1e-6;
    const fitsHeightTightly = Math.abs(box.h * scale - (vh - 2 * padding)) < 1e-6;
    expect(fitsWidthTightly || fitsHeightTightly).toBe(true);
  });

  it('centers the camera on the box', () => {
    const box = { x: 100, y: 200, w: 400, h: 200 };
    const cam = fitTo(box, 800, 600);
    expect(cam.cx).toBeCloseTo(300, 6);
    expect(cam.cy).toBeCloseTo(300, 6);
  });

  it('does not throw or produce NaN for a zero-size box', () => {
    const cam = fitTo({ x: 10, y: 10, w: 0, h: 0 }, 800, 600);
    expect(Number.isFinite(cam.cx)).toBe(true);
    expect(Number.isFinite(cam.cy)).toBe(true);
    expect(Number.isFinite(scaleOf(cam))).toBe(true);
  });
});

describe('visibleRect', () => {
  it('is centred on the camera and inflated by the margin', () => {
    const cam = createCamera(0, 0, 2);
    const vw = 800;
    const vh = 600;
    const margin = 100;
    const rect = visibleRect(cam, vw, vh, margin);

    const center = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    expect(center.x).toBeCloseTo(0, 9);
    expect(center.y).toBeCloseTo(0, 9);

    const expectedW = (vw + 2 * margin) / 2;
    expect(rect.w).toBeCloseTo(expectedW, 9);
  });

  it('contains the camera centre', () => {
    const cam = createCamera(5, 7, 10);
    const rect = visibleRect(cam, 1920, 1080);
    expect(rect.x).toBeLessThanOrEqual(5);
    expect(rect.y).toBeLessThanOrEqual(7);
    expect(rect.x + rect.w).toBeGreaterThanOrEqual(5);
    expect(rect.y + rect.h).toBeGreaterThanOrEqual(7);
  });
});

describe('cameraEquals', () => {
  it('is true for identical cameras', () => {
    const a = createCamera(1, 2, 3);
    const b = createCamera(1, 2, 3);
    expect(cameraEquals(a, b)).toBe(true);
  });

  it('is false when any field differs', () => {
    const a = createCamera(1, 2, 3);
    expect(cameraEquals(a, createCamera(1.0001, 2, 3))).toBe(false);
    expect(cameraEquals(a, createCamera(1, 2, 3.0001))).toBe(false);
  });
});
