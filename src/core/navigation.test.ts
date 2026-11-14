import { describe, it, expect } from 'vitest';
import { createStore, createEmptyDoc } from '@/core/store';
import {
  cameraForBounds,
  contentBounds,
  createCameraHistory,
  findNearestContent,
  flyTo,
} from '@/core/navigation';
import { createCamera, scaleOf } from '@/core/camera';
import type { Store } from '@/core/store';

const VW = 1000;
const VH = 800;

function geo(x: number, y: number, w: number, h: number): Record<string, unknown> {
  return {
    type: 'geo',
    x,
    y,
    w,
    h,
    style: {
      stroke: 't:ink',
      fill: 't:surface',
      fillStyle: 'solid',
      strokeWidth: 'm',
      dash: 'solid',
      sketchiness: 0,
    },
  };
}

/** A dense 10x10 grid of small shapes near the origin. */
function seedGrid(store: Store): void {
  store.transact('seed', (tx) => {
    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 10; c++) {
        tx.add(geo(c * 100, r * 80, 80, 60) as never);
      }
    }
  });
}

describe('findNearestContent', () => {
  it('finds a dense cluster from far-away empty space', () => {
    const store = createStore(createEmptyDoc());
    seedGrid(store);

    const result = findNearestContent(store, createCamera(4.2e7, -3.1e7, 1), VW, VH);
    expect(result).not.toBeNull();
    expect(result!.ids.length).toBe(100);
    // The whole grid, not one lonely rectangle.
    expect(result!.bounds.w).toBeGreaterThan(900);
    expect(result!.distance).toBeGreaterThan(1e7);
  });

  it('ignores a page-sized backdrop and frames the actual work', () => {
    // Regression. A huge background rectangle containing the work used to
    // (a) be returned by every spatial query via the index's oversized-shape
    // overflow set, stopping the ring search on the first probe, and
    // (b) join the cluster and drag the fitted camera ~1000x too far out.
    const store = createStore(createEmptyDoc());
    seedGrid(store);
    store.transact('backdrop', (tx) => {
      tx.add(geo(-5e5, -5e5, 1e6, 1e6) as never);
    });

    const result = findNearestContent(store, createCamera(4.2e7, -3.1e7, 1), VW, VH);
    expect(result).not.toBeNull();
    // The backdrop must not be what we fly to.
    expect(result!.bounds.w).toBeLessThan(5000);
    expect(result!.ids.length).toBeGreaterThan(50);

    const cam = cameraForBounds(result!.bounds, VW, VH);
    // Framing the grid, not the 1e6 backdrop (which would be ~7e-4).
    expect(scaleOf(cam)).toBeGreaterThan(0.1);
  });

  it('finds a lone shape a billion units away', () => {
    const store = createStore(createEmptyDoc());
    store.transact('seed', (tx) => {
      tx.add(geo(1e9, -1e9, 100, 60) as never);
    });

    const result = findNearestContent(store, createCamera(0, 0, 1), VW, VH);
    expect(result).not.toBeNull();
    expect(result!.ids.length).toBe(1);
    expect(result!.bounds.x).toBeCloseTo(1e9, 0);
  });

  it('returns null for an empty page', () => {
    const store = createStore(createEmptyDoc());
    expect(findNearestContent(store, createCamera(0, 0, 1), VW, VH)).toBeNull();
    expect(contentBounds(store)).toBeNull();
  });

  it('skipVisible moves you on instead of re-centring where you already are', () => {
    const store = createStore(createEmptyDoc());
    seedGrid(store);
    store.transact('distant', (tx) => {
      tx.add(geo(500000, 500000, 80, 60) as never);
    });

    // Sitting on the grid, asking for the NEXT thing.
    const cam = createCamera(450, 360, 1);
    const result = findNearestContent(store, cam, VW, VH, { skipVisible: true });
    expect(result).not.toBeNull();
    // Must have left the grid behind.
    expect(result!.bounds.x).toBeGreaterThan(1000);
  });
});

describe('cameraForBounds', () => {
  it('does not zoom absurdly far in on a tiny shape', () => {
    const cam = cameraForBounds({ x: 0, y: 0, w: 2, h: 2 }, VW, VH);
    expect(scaleOf(cam)).toBeLessThanOrEqual(2.0001);
  });

  it('does not collapse to minimum zoom when the viewport is not sized yet', () => {
    // Regression: clicking "find my work" after a reload but before the
    // ResizeObserver had sized the canvas gave vw/vh = 0, and fitTo's
    // available-width floor turned that into a ~1e-10 scale clamped to
    // MIN_SCALE — stranding you at 1e-7 zoom staring at nothing.
    const cam = cameraForBounds({ x: 0, y: 0, w: 1290, h: 1050 }, 0, 0);
    expect(scaleOf(cam)).toBe(1);
    expect(cam.cx).toBe(645);
    expect(cam.cy).toBe(525);
  });
});

describe('CameraHistory', () => {
  const entry = (label: string) => ({ camera: createCamera(0, 0, 1), label, pageId: 'p1' });

  it('starts empty', () => {
    const h = createCameraHistory();
    expect(h.canBack()).toBe(false);
    expect(h.canForward()).toBe(false);
    expect(h.backLabel()).toBeNull();
  });

  it('goes back and then forward again', () => {
    const h = createCameraHistory();
    h.push(entry('A'));
    expect(h.canBack()).toBe(true);

    const back = h.back(entry('B'));
    expect(back?.label).toBe('A');
    expect(h.canForward()).toBe(true);

    const fwd = h.forward(entry('A'));
    expect(fwd?.label).toBe('B');
  });

  it('discards the forward trail on a new jump, like a browser', () => {
    const h = createCameraHistory();
    h.push(entry('A'));
    h.back(entry('B'));
    expect(h.canForward()).toBe(true);

    h.push(entry('C'));
    expect(h.canForward()).toBe(false);
  });

  it('respects its limit', () => {
    const h = createCameraHistory(3);
    for (const l of ['A', 'B', 'C', 'D', 'E']) h.push(entry(l));
    // Oldest dropped; most recent retained.
    expect(h.backLabel()).toBe('E');
    let count = 0;
    while (h.canBack()) {
      h.back(entry('x'));
      count++;
    }
    expect(count).toBe(3);
  });

  it('notifies subscribers', () => {
    const h = createCameraHistory();
    let fired = 0;
    const off = h.subscribe(() => fired++);
    h.push(entry('A'));
    expect(fired).toBe(1);
    off();
    h.push(entry('B'));
    expect(fired).toBe(1);
  });
});

describe('flyTo', () => {
  it('jumps straight to the target when motion is reduced', () => {
    const from = createCamera(0, 0, 1);
    const to = createCamera(500, 500, 4);
    const frames: number[] = [];
    let done = false;

    flyTo(from, to, {
      reducedMotion: true,
      onFrame: (cam) => frames.push(scaleOf(cam)),
      onDone: () => {
        done = true;
      },
    });

    expect(done).toBe(true);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toBeCloseTo(4, 5);
  });
});
