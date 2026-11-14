import { describe, it, expect, vi } from 'vitest';
import type { ShapeStyle } from '@/core/types';
import { rectFromDrag, defaultRectAt, DEFAULT_SHAPE_SIZE } from '@/tools/shape';
import { containedIds, nextFrameName } from '@/tools/frame';
import { LaserTrail, trailOpacity, LASER_LIFETIME_MS } from '@/tools/laser';
import {
  measureLine,
  snapMeasureEnd,
  formatDistance,
  formatAngle,
  formatMeasurement,
} from '@/tools/measure';
import { getDefaultStyle, setDefaultStyle, subscribeDefaultStyle } from '@/tools/eyedropper';

const NO_MODS = { shift: false, alt: false };

describe('rectFromDrag', () => {
  it('spans the drag and normalises a reversed drag', () => {
    expect(rectFromDrag({ x: 0, y: 0 }, { x: 50, y: 20 }, NO_MODS)).toEqual({ x: 0, y: 0, w: 50, h: 20 });
    expect(rectFromDrag({ x: 50, y: 20 }, { x: 0, y: 0 }, NO_MODS)).toEqual({ x: 0, y: 0, w: 50, h: 20 });
  });

  it('shift makes a square whose side is the larger drag extent', () => {
    // Dragged left 30 and down 10: side 30, extending left and down from the start.
    expect(rectFromDrag({ x: 0, y: 0 }, { x: -30, y: 10 }, { shift: true, alt: false })).toEqual({
      x: -30,
      y: 0,
      w: 30,
      h: 30,
    });
  });

  it('alt draws from the centre outward', () => {
    expect(rectFromDrag({ x: 100, y: 100 }, { x: 120, y: 110 }, { shift: false, alt: true })).toEqual({
      x: 80,
      y: 90,
      w: 40,
      h: 20,
    });
  });

  it('shift and alt together give a square centred on the start', () => {
    expect(rectFromDrag({ x: 100, y: 100 }, { x: 120, y: 110 }, { shift: true, alt: true })).toEqual({
      x: 80,
      y: 80,
      w: 40,
      h: 40,
    });
  });

  it('never produces a zero-sized side', () => {
    const r = rectFromDrag({ x: 0, y: 0 }, { x: 50, y: 0 }, NO_MODS);
    expect(r.w).toBe(50);
    expect(r.h).toBeGreaterThan(0);
  });
});

describe('defaultRectAt (click with no drag)', () => {
  it('places the default size centred on the click', () => {
    expect(defaultRectAt({ x: 50, y: 50 }, false)).toEqual({ x: -30, y: 0, w: 160, h: 100 });
    expect(DEFAULT_SHAPE_SIZE).toEqual({ w: 160, h: 100 });
  });

  it('shift click gives a centred square', () => {
    expect(defaultRectAt({ x: 50, y: 50 }, true)).toEqual({ x: 0, y: 0, w: 100, h: 100 });
  });

  it('is never zero-sized', () => {
    const r = defaultRectAt({ x: 0, y: 0 }, false);
    expect(r.w).toBeGreaterThan(0);
    expect(r.h).toBeGreaterThan(0);
  });
});

describe('frame containment', () => {
  const frame = { x: 0, y: 0, w: 100, h: 100 };
  const cand = (id: string, x: number, y: number, w: number, h: number) => ({ id, rect: { x, y, w, h } });

  it('adopts shapes fully inside, including ones touching the edge or matching exactly', () => {
    const ids = containedIds(frame, [
      cand('inside', 10, 10, 20, 20),
      cand('touching', 80, 80, 20, 20),
      cand('exact', 0, 0, 100, 100),
    ]);
    expect(ids).toEqual(['inside', 'touching', 'exact']);
  });

  it('leaves out shapes that straddle the edge or lie outside', () => {
    const ids = containedIds(frame, [cand('straddle', 90, 90, 20, 20), cand('outside', 200, 0, 10, 10)]);
    expect(ids).toEqual([]);
  });

  it('names frames sequentially', () => {
    expect(nextFrameName(0)).toBe('Frame 1');
    expect(nextFrameName(4)).toBe('Frame 5');
  });
});

describe('laser trail', () => {
  it('opacity is 1 when fresh, falls monotonically, and is 0 at the lifetime', () => {
    expect(trailOpacity(0)).toBe(1);
    let prev = trailOpacity(0);
    for (let age = 50; age < LASER_LIFETIME_MS; age += 50) {
      const o = trailOpacity(age);
      expect(o).toBeLessThan(prev);
      expect(o).toBeGreaterThan(0);
      prev = o;
    }
    expect(trailOpacity(LASER_LIFETIME_MS)).toBe(0);
    expect(trailOpacity(LASER_LIFETIME_MS * 3)).toBe(0);
  });

  it('drops points older than the lifetime and keeps younger ones', () => {
    const trail = new LaserTrail(8, 1000);
    trail.push(1, 1, 0);
    trail.push(2, 2, 500);
    trail.push(3, 3, 900);

    trail.prune(1000); // first point is exactly one lifetime old
    expect(trail.size).toBe(2);
    expect(trail.x(0)).toBe(2);

    trail.prune(1600); // second point is 1100 old
    expect(trail.size).toBe(1);
    expect(trail.x(0)).toBe(3);

    trail.prune(2000);
    expect(trail.size).toBe(0);
  });

  it('opacity decreases from newest to oldest, so older segments are fainter', () => {
    const trail = new LaserTrail(8, 1000);
    trail.push(0, 0, 0);
    trail.push(1, 0, 300);
    trail.push(2, 0, 600);
    const now = 700;
    trail.prune(now);
    const opacities = Array.from({ length: trail.size }, (_, i) => trailOpacity(now - trail.t(i)));
    for (let i = 1; i < opacities.length; i++) {
      expect(opacities[i]).toBeGreaterThan(opacities[i - 1]!);
    }
  });

  it('the ring buffer overwrites the oldest point when full', () => {
    const trail = new LaserTrail(3, 1000);
    for (let i = 0; i < 5; i++) trail.push(i, 0, i);
    expect(trail.size).toBe(3);
    expect(trail.x(0)).toBe(2);
    expect(trail.x(2)).toBe(4);
  });

  it('clear empties the trail', () => {
    const trail = new LaserTrail(4, 1000);
    trail.push(1, 1, 0);
    trail.clear();
    expect(trail.size).toBe(0);
  });
});

describe('measure', () => {
  it('computes distance and angle in degrees within [0, 360)', () => {
    const m = measureLine({ x: 0, y: 0 }, { x: 3, y: 4 });
    expect(m.distance).toBeCloseTo(5, 10);
    expect(m.angleDeg).toBeCloseTo(53.1301, 3);
    expect(measureLine({ x: 0, y: 0 }, { x: 1, y: 0 }).angleDeg).toBeCloseTo(0, 10);
    // y points down, so +90 is straight down the screen.
    expect(measureLine({ x: 0, y: 0 }, { x: 0, y: 1 }).angleDeg).toBeCloseTo(90, 10);
    expect(measureLine({ x: 0, y: 0 }, { x: -1, y: 0 }).angleDeg).toBeCloseTo(180, 10);
    expect(measureLine({ x: 0, y: 0 }, { x: 0, y: -1 }).angleDeg).toBeCloseTo(270, 10);
  });

  it('without shift the end is unchanged', () => {
    const end = { x: 100, y: 10 };
    expect(snapMeasureEnd({ x: 0, y: 0 }, end, false)).toBe(end);
  });

  it('shift snaps a near-horizontal drag to exactly horizontal, keeping length', () => {
    const snapped = snapMeasureEnd({ x: 0, y: 0 }, { x: 100, y: 10 }, true);
    expect(snapped.y).toBeCloseTo(0, 9);
    expect(snapped.x).toBeCloseTo(Math.hypot(100, 10), 9);
  });

  it('shift snaps to the nearest 15 degrees', () => {
    // atan2(25, 100) is about 14 degrees, nearest step 15.
    const snapped = snapMeasureEnd({ x: 0, y: 0 }, { x: 100, y: 25 }, true);
    expect(measureLine({ x: 0, y: 0 }, snapped).angleDeg).toBeCloseTo(15, 9);
    const diag = snapMeasureEnd({ x: 0, y: 0 }, { x: 100, y: 99 }, true);
    expect(measureLine({ x: 0, y: 0 }, diag).angleDeg).toBeCloseTo(45, 9);
  });

  it('shift on a zero-length drag returns the same point', () => {
    const origin = { x: 5, y: 5 };
    expect(snapMeasureEnd(origin, origin, true)).toBe(origin);
  });

  it('formats distances and angles for display', () => {
    expect(formatDistance(42.56)).toBe('42.6');
    expect(formatDistance(0)).toBe('0');
    expect(formatDistance(150.4)).toBe('150');
    expect(formatAngle(37.46)).toBe('37.5°');
    expect(formatAngle(359.99)).toBe('0°');
    expect(formatMeasurement({ distance: 100, angleDeg: 90 })).toBe('100 units · 90°');
  });
});

describe('eyedropper style store', () => {
  const sample: ShapeStyle = {
    stroke: '#123456',
    fill: 't:accent1',
    fillStyle: 'solid',
    strokeWidth: 'l',
    dash: 'dashed',
    sketchiness: 1,
  };

  it('stores a copy and notifies subscribers with a copy', () => {
    const seen = vi.fn();
    const unsubscribe = subscribeDefaultStyle(seen);
    setDefaultStyle(sample);
    expect(getDefaultStyle()).toEqual(sample);
    expect(seen).toHaveBeenCalledTimes(1);

    // Mutating a returned copy must not change the stored default.
    const copy = getDefaultStyle();
    copy.stroke = '#000000';
    expect(getDefaultStyle().stroke).toBe('#123456');

    unsubscribe();
    setDefaultStyle(sample);
    expect(seen).toHaveBeenCalledTimes(1);
  });
});
