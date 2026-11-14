import { describe, expect, it } from 'vitest';
import { createEmptyDoc, createStore } from '@/core/store';
import { createHistory } from '@/core/history';
import type { Rect, Shape } from '@/core/types';
import {
  applyMove,
  computeResize,
  computeRotationDelta,
  deleteShapes,
  duplicateShapes,
  expandMoveSet,
  handleWorldPositions,
  hitHandle,
  marqueeMatches,
  marqueeRect,
  nudgeShapes,
  resizePatch,
  rotateShapePatch,
  scaleRectInBox,
  transformBoxOf,
} from '@/tools/select';

const BOX: Rect = { x: 100, y: 100, w: 200, h: 100 };
const none = { lockAspect: false, fromCenter: false };
const near = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);

describe('marquee', () => {
  const area = marqueeRect({ x: 50, y: 50 }, { x: 0, y: 0 });
  it('normalises corners', () => expect(area).toEqual({ x: 0, y: 0, w: 50, h: 50 }));
  it('intersect vs contain', () => {
    const overlap: Rect = { x: 40, y: 40, w: 30, h: 30 };
    const inside: Rect = { x: 10, y: 10, w: 20, h: 20 };
    expect(marqueeMatches(overlap, area, false)).toBe(true);
    expect(marqueeMatches(overlap, area, true)).toBe(false);
    expect(marqueeMatches(inside, area, true)).toBe(true);
    expect(marqueeMatches({ x: 200, y: 200, w: 5, h: 5 }, area, false)).toBe(false);
  });
});

describe('computeResize (unrotated)', () => {
  it('e handle grows width, keeps left edge', () => {
    expect(computeResize(BOX, 0, 'e', { x: 400, y: 999 }, none)).toEqual({ x: 100, y: 100, w: 300, h: 100 });
  });
  it('w handle keeps right edge', () => {
    expect(computeResize(BOX, 0, 'w', { x: 50, y: 0 }, none)).toEqual({ x: 50, y: 100, w: 250, h: 100 });
  });
  it('s handle keeps top edge', () => {
    expect(computeResize(BOX, 0, 's', { x: 0, y: 300 }, none)).toEqual({ x: 100, y: 100, w: 200, h: 200 });
  });
  it('n handle keeps bottom edge', () => {
    expect(computeResize(BOX, 0, 'n', { x: 0, y: 50 }, none)).toEqual({ x: 100, y: 50, w: 200, h: 150 });
  });
  it('corners anchor the opposite corner', () => {
    expect(computeResize(BOX, 0, 'se', { x: 350, y: 250 }, none)).toEqual({ x: 100, y: 100, w: 250, h: 150 });
    expect(computeResize(BOX, 0, 'nw', { x: 50, y: 50 }, none)).toEqual({ x: 50, y: 50, w: 250, h: 150 });
    expect(computeResize(BOX, 0, 'ne', { x: 350, y: 50 }, none)).toEqual({ x: 100, y: 50, w: 250, h: 150 });
    expect(computeResize(BOX, 0, 'sw', { x: 50, y: 250 }, none)).toEqual({ x: 50, y: 100, w: 250, h: 150 });
  });
  it('clamps to MIN_SIZE instead of flipping', () => {
    const r = computeResize(BOX, 0, 'e', { x: 0, y: 0 }, none);
    expect(r.w).toBe(1);
    expect(r.x).toBe(100);
  });
  it('shift locks aspect on corners', () => {
    const r = computeResize(BOX, 0, 'se', { x: 500, y: 150 }, { lockAspect: true, fromCenter: false });
    expect(r).toEqual({ x: 100, y: 100, w: 400, h: 200 });
  });
  it('shift on an edge handle scales the other axis about its centre', () => {
    const r = computeResize(BOX, 0, 'e', { x: 500, y: 0 }, { lockAspect: true, fromCenter: false });
    expect(r).toEqual({ x: 100, y: 50, w: 400, h: 200 });
  });
  it('alt resizes about the centre', () => {
    const r = computeResize(BOX, 0, 'e', { x: 400, y: 0 }, { lockAspect: false, fromCenter: true });
    expect(r).toEqual({ x: 0, y: 100, w: 400, h: 100 });
    const c = computeResize(BOX, 0, 'se', { x: 300, y: 250 }, { lockAspect: false, fromCenter: true });
    expect(c).toEqual({ x: 100, y: 50, w: 200, h: 200 });
  });
  it('shift+alt keeps aspect and centre', () => {
    const r = computeResize(BOX, 0, 'se', { x: 400, y: 200 }, { lockAspect: true, fromCenter: true });
    near(r.x + r.w / 2, 200);
    near(r.y + r.h / 2, 150);
    near(r.w / r.h, 2);
  });
});

describe('computeResize (rotated)', () => {
  it('keeps the opposite corner fixed in world space', () => {
    const rot = Math.PI / 3;
    const before = handleWorldPositions(BOX, rot);
    const dragTo = { x: before.se.x + 30, y: before.se.y - 10 };
    const next = computeResize(BOX, rot, 'se', dragTo, none);
    const after = handleWorldPositions(next, rot);
    near(after.nw.x, before.nw.x);
    near(after.nw.y, before.nw.y);
    near(after.se.x, dragTo.x);
    near(after.se.y, dragTo.y);
  });
  it('keeps the centre fixed with alt', () => {
    const rot = 1;
    const p = handleWorldPositions(BOX, rot).e;
    const next = computeResize(BOX, rot, 'e', { x: p.x + 20, y: p.y + 5 }, { lockAspect: false, fromCenter: true });
    near(next.x + next.w / 2, 200);
    near(next.y + next.h / 2, 150);
  });
});

describe('rotation', () => {
  const deg = (d: number) => (d * Math.PI) / 180;
  it('free rotation is the raw angle delta', () => {
    near(computeRotationDelta(0, 0.1, 0.5, false), 0.4);
  });
  it('shift snaps the absolute rotation to 15 degrees', () => {
    near(computeRotationDelta(0, 0, deg(40), true), deg(45));
    near(computeRotationDelta(deg(10), 0, deg(3), true), deg(5)); // 13 -> 15
  });
  it('rotates a shape about a pivot', () => {
    const s = { x: 0, y: 0, w: 10, h: 10, rotation: 0 } as Shape;
    const patch = rotateShapePatch(s, { x: 0, y: 5 }, Math.PI / 2);
    // centre (5,5) about (0,5) by 90deg clockwise (y-down) -> (0,10)
    near((patch.x as number) + 5, 0);
    near((patch.y as number) + 5, 10);
    near(patch.rotation as number, Math.PI / 2);
  });
  it('own-centre pivot leaves position untouched', () => {
    const s = { x: 10, y: 20, w: 30, h: 40, rotation: 0.3 } as Shape;
    const p = rotateShapePatch(s, { x: 25, y: 40 }, 1);
    near(p.x as number, 10);
    near(p.y as number, 20);
  });
});

describe('multi-select scaling', () => {
  it('scales children proportionally within the box', () => {
    const from: Rect = { x: 0, y: 0, w: 100, h: 100 };
    const to: Rect = { x: 50, y: 50, w: 200, h: 50 };
    expect(scaleRectInBox({ x: 25, y: 50, w: 50, h: 20 }, from, to)).toEqual({ x: 100, y: 75, w: 100, h: 10 });
  });
  it('is the identity when the box is unchanged', () => {
    const r = { x: 3, y: 4, w: 5, h: 6 };
    expect(scaleRectInBox(r, BOX, BOX)).toEqual(r);
  });
});

describe('handle hit-testing', () => {
  it('finds corners, edges and the rotate handle at scale 1', () => {
    expect(hitHandle(BOX, 0, { x: 300, y: 200 }, 1)).toBe('se');
    expect(hitHandle(BOX, 0, { x: 200, y: 100 }, 1)).toBe('n');
    expect(hitHandle(BOX, 0, { x: 200, y: 100 - 24 }, 1)).toBe('rotate');
    expect(hitHandle(BOX, 0, { x: 200, y: 150 }, 1)).toBeNull();
  });
  it('tolerance is constant in screen px', () => {
    expect(hitHandle(BOX, 0, { x: 300 + 1, y: 200 }, 4)).toBe('se');
    expect(hitHandle(BOX, 0, { x: 300 + 20, y: 200 }, 4)).toBeNull();
  });
  it('transformBoxOf: single keeps rotation, multi uses bounds', () => {
    const a = { x: 1, y: 2, w: 3, h: 4, rotation: 0.5 } as Shape;
    const b = { x: 9, y: 9, w: 1, h: 1, rotation: 0 } as Shape;
    expect(transformBoxOf([a], null)).toEqual({ box: { x: 1, y: 2, w: 3, h: 4 }, rotation: 0.5 });
    expect(transformBoxOf([a, b], BOX)).toEqual({ box: BOX, rotation: 0 });
    expect(transformBoxOf([], null)).toBeNull();
  });
});

function setup() {
  const store = createStore(createEmptyDoc());
  const history = createHistory(store);
  const made = store.transact('seed', (tx) => [
    tx.add({ type: 'geo', x: 0, y: 0, w: 100, h: 100 }),
    tx.add({ type: 'geo', x: 200, y: 0, w: 50, h: 50 }),
    tx.add({ type: 'geo', x: 0, y: 300, w: 10, h: 10, locked: true }),
  ]);
  history.clear();
  return { store, history, a: made[0] as Shape, b: made[1] as Shape, c: made[2] as Shape };
}

function snap(store: ReturnType<typeof createStore>, ids: string[]): Map<string, Shape> {
  return new Map(ids.map((id) => [id, { ...store.expect(id) } as Shape]));
}

describe('drag undo', () => {
  it('many move frames are exactly one undo entry', () => {
    const { store, history, a, b } = setup();
    const initials = snap(store, expandMoveSet(store, [a.id, b.id]));
    for (let i = 1; i <= 30; i++) applyMove(store, initials, i * 2, i, 'move:1');
    expect(store.expect(a.id).x).toBe(60);
    expect(store.expect(a.id).y).toBe(30);
    expect(store.expect(b.id).x).toBe(260);
    expect(history.canUndo()).toBe(true);
    history.undo();
    expect(store.expect(a.id).x).toBe(0);
    expect(store.expect(b.id).x).toBe(200);
    expect(history.canUndo()).toBe(false);
    history.redo();
    expect(store.expect(a.id).x).toBe(60);
  });

  it('alt-drag duplicate plus moves undo as one step', () => {
    const { store, history, a } = setup();
    const [copy] = duplicateShapes(store, [a.id], { x: 0, y: 0 }, { coalesceKey: 'move:2' });
    const init = snap(store, [copy as string]);
    for (let i = 1; i <= 5; i++) applyMove(store, init, i * 10, 0, 'move:2');
    expect(store.ordered()).toHaveLength(4);
    expect(store.expect(copy as string).x).toBe(50);
    history.undo();
    expect(store.ordered()).toHaveLength(3);
    expect(history.canUndo()).toBe(false);
  });

  it('locked shapes never move', () => {
    const { store, c } = setup();
    expect(expandMoveSet(store, [c.id])).toEqual([]);
  });
});

describe('store ops', () => {
  it('duplicate offsets, remaps parents, keeps originals', () => {
    const { store, a } = setup();
    const frame = store.transact('f', (tx) => tx.add({ type: 'frame', x: 500, y: 500, w: 300, h: 300 }));
    const child = store.transact('c', (tx) =>
      tx.add({ type: 'geo', x: 510, y: 510, w: 20, h: 20, parent: frame.id }),
    );
    const [copy] = duplicateShapes(store, [frame.id, a.id], { x: 16, y: 16 });
    const newFrame = store.expect(copy as string);
    expect(newFrame.x).toBe(516);
    const kids = store.childrenOf(newFrame.id);
    expect(kids).toHaveLength(1);
    expect(kids[0]?.x).toBe(526);
    expect(store.expect(child.id).parent).toBe(frame.id);
  });

  it('nudge taps coalesce into one undo step', () => {
    const { store, history, a } = setup();
    nudgeShapes(store, [a.id], 1, 0);
    nudgeShapes(store, [a.id], 10, 0);
    expect(store.expect(a.id).x).toBe(11);
    history.undo();
    expect(store.expect(a.id).x).toBe(0);
  });

  it('delete skips locked shapes and undoes in one step', () => {
    const { store, history, a, c } = setup();
    expect(deleteShapes(store, [a.id, c.id])).toBe(1);
    expect(store.get(a.id)).toBeUndefined();
    expect(store.get(c.id)).toBeDefined();
    history.undo();
    expect(store.get(a.id)).toBeDefined();
  });

  it('resizePatch always yields the new box', () => {
    const { a } = setup();
    expect(resizePatch(a, { x: 1, y: 2, w: 3, h: 4 }, 'se', false)).toMatchObject({ x: 1, y: 2, w: 3, h: 4 });
  });
});
