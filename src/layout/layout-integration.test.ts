/**
 * Integration tests across the layout modules, owned by the director.
 *
 * These cover seams rather than single modules — the places where two pieces
 * each pass their own tests while disagreeing with one another.
 */

import { describe, it, expect } from 'vitest';
import { createStore, createEmptyDoc, type Store } from '@/core/store';
import { createHistory } from '@/core/history';
import { computeSnap, gatherCandidates, createSnapResult } from '@/layout/snap';
import { applyTidy } from '@/layout/tidy';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { shapeBounds } from '@/core/navigation';
import type { Editor } from '@/editor';
import type { Rect, ShapeId } from '@/core/types';

registerAllShapeUtils();

function geo(x: number, y: number, w = 160, h = 100, strokeWidth: 's' | 'm' | 'xl' = 'm') {
  return {
    type: 'geo' as const,
    geo: 'rect' as const,
    x,
    y,
    w,
    h,
    style: {
      stroke: 't:accent1' as const,
      fill: 't:surfaceAlt' as const,
      fillStyle: 'solid' as const,
      strokeWidth,
      dash: 'solid' as const,
      sketchiness: 0 as const,
    },
    label: {
      text: '',
      font: 'sans' as const,
      fontSize: 14,
      bold: false,
      italic: false,
      align: 'center' as const,
      valign: 'middle' as const,
      color: 't:ink' as const,
    },
  };
}

/** Minimal Editor stand-in: only what gatherCandidates actually reaches for. */
function fakeEditor(store: Store): Editor {
  return {
    store,
    camera: store.page.camera,
    vw: 1280,
    vh: 800,
    renderer: { view: { scale: 1, dpr: 1, vw: 1280, vh: 800 } },
  } as unknown as Editor;
}

describe('snap candidates use the geometric box, not render bounds', () => {
  it('a snapped shape lands EXACTLY on its neighbour', () => {
    // Regression. gatherCandidates returned shapeBounds, which inflates by
    // stroke width so culling never clips. The dragged shape, meanwhile, is
    // tracked by its raw x/y/w/h. Aligning a raw box to a padded one left the
    // shape 2.25 world units short of alignment — snapping that visibly fails
    // to snap, which is worse than none at all.
    const store = createStore(createEmptyDoc());
    const ids = store.transact('seed', (tx) => {
      const ref = tx.add(geo(0, 0) as never).id;
      const mover = tx.add(geo(400, 7) as never).id;
      return { ref, mover };
    });

    const editor = fakeEditor(store);
    const candidates = gatherCandidates(editor, [ids.mover]);
    expect(candidates.length).toBeGreaterThan(0);

    const refShape = store.expect(ids.ref);
    const cand = candidates[0] as Rect;
    expect(cand.x).toBe(refShape.x);
    expect(cand.y).toBe(refShape.y);
    expect(cand.w).toBe(refShape.w);
    expect(cand.h).toBe(refShape.h);

    // And the padded render bounds really are different, so this test would
    // have failed before the fix rather than passing vacuously.
    const padded = shapeBounds(refShape);
    expect(padded.x).toBeLessThan(refShape.x);

    const moving = { x: 400, y: 7, w: 160, h: 100 };
    const result = computeSnap(moving, candidates, { scale: 1 }, createSnapResult());
    expect(moving.y + result.dy).toBe(0);
  });

  it('shapes with different stroke widths still align to each other', () => {
    // With padded bounds, a thin-stroked and a thick-stroked shape could never
    // agree on where their edges were.
    const store = createStore(createEmptyDoc());
    const ids = store.transact('seed', (tx) => ({
      thin: tx.add(geo(0, 0, 160, 100, 's') as never).id,
      thick: tx.add(geo(400, 6, 160, 100, 'xl') as never).id,
    }));
    const candidates = gatherCandidates(fakeEditor(store), [ids.thick]);
    const result = computeSnap({ x: 400, y: 6, w: 160, h: 100 }, candidates, { scale: 1 }, createSnapResult());
    expect(6 + result.dy).toBe(0);
  });
});

describe('tidy through the store', () => {
  const messy = (store: Store): ShapeId[] =>
    store.transact('seed', (tx) =>
      [
        [0, 0],
        [210, 7],
        [415, -5],
        [5, 160],
        [220, 151],
      ].map(([x, y]) => tx.add(geo(x as number, y as number) as never).id)
    );

  it('tidies, and a second tidy moves nothing (idempotent through the store)', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const ids = messy(store);

    const movedFirst = applyTidy(store, history, ids, { kind: 'tidy', strategy: 'auto' });
    expect(movedFirst).toBeGreaterThan(0);

    const movedSecond = applyTidy(store, history, ids, { kind: 'tidy', strategy: 'auto' });
    expect(movedSecond).toBe(0);
  });

  it('a whole tidy is ONE undo entry that restores every position', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const ids = messy(store);
    const before = ids.map((id) => ({ id, x: store.expect(id).x, y: store.expect(id).y }));

    applyTidy(store, history, ids, { kind: 'tidy', strategy: 'auto' });
    expect(history.undoLabel()).not.toBe('seed');

    history.undo();
    for (const b of before) {
      expect(store.expect(b.id).x).toBeCloseTo(b.x, 6);
      expect(store.expect(b.id).y).toBeCloseTo(b.y, 6);
    }
  });

  it('leaves locked shapes exactly where they are', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const ids = messy(store);
    const lockedId = ids[2] as ShapeId;
    store.transact('lock', (tx) => tx.update(lockedId, { locked: true }));
    const x = store.expect(lockedId).x;
    const y = store.expect(lockedId).y;

    applyTidy(store, history, ids, { kind: 'tidy', strategy: 'auto' });

    expect(store.expect(lockedId).x).toBe(x);
    expect(store.expect(lockedId).y).toBe(y);
  });
});
