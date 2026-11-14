/**
 * Regression tests for undo during an in-flight layout animation.
 *
 * Owned by the director. This is a seam: `animate` writes its single history
 * entry only when it settles, so anything that undoes before then skips the
 * operation entirely and undoes whatever came before it.
 *
 * Found by driving the real app: a tidy was still animating (the browser pane
 * was hidden, so requestAnimationFrame was frozen), undo was pressed, and
 * instead of reverting the tidy it deleted the nine shapes created before it.
 */

import { describe, it, expect } from 'vitest';
import { createStore, createEmptyDoc, type Store } from '@/core/store';
import { createHistory, type History } from '@/core/history';
import { animateLayout, settlePendingLayout, hasPendingLayout } from '@/layout/animate';
import { registerAllShapeUtils } from '@/render/shapes/register';
import type { ShapeId } from '@/core/types';

registerAllShapeUtils();

function geo(x: number, y: number) {
  return {
    type: 'geo' as const,
    geo: 'rect' as const,
    x,
    y,
    w: 100,
    h: 80,
    style: {
      stroke: 't:accent1' as const,
      fill: 't:surfaceAlt' as const,
      fillStyle: 'solid' as const,
      strokeWidth: 'm' as const,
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

/** A scheduler we never tick — i.e. a hidden tab, where rAF is frozen. */
function frozenScheduler() {
  const pending: FrameRequestCallback[] = [];
  return {
    now: () => 0,
    raf: (cb: FrameRequestCallback) => {
      pending.push(cb);
      return pending.length;
    },
    caf: () => {},
    pending,
  };
}

function seed(store: Store): ShapeId[] {
  return store.transact('Create shapes', (tx) => [geo(0, 0), geo(200, 0), geo(400, 0)].map((g) => tx.add(g as never).id));
}

describe('undo while a layout animation is in flight', () => {
  let store: Store;
  let history: History;
  let ids: ShapeId[];

  const setup = (): void => {
    store = createStore(createEmptyDoc());
    history = createHistory(store);
    ids = seed(store);
  };

  it('an unsettled animation leaves no history entry (the hazard itself)', () => {
    setup();
    const sched = frozenScheduler();
    animateLayout(store, history, [{ id: ids[0] as ShapeId, to: { x: 999, y: 999 } }], {
      label: 'Tidy up',
      ...sched,
    });
    // rAF never ticks, so nothing has settled.
    expect(hasPendingLayout(store)).toBe(true);
    expect(history.undoLabel()).toBe('Create shapes');
  });

  it('settling first makes undo revert the LAYOUT, not the previous operation', () => {
    setup();
    const sched = frozenScheduler();
    animateLayout(store, history, [{ id: ids[0] as ShapeId, to: { x: 999, y: 999 } }], {
      label: 'Tidy up',
      ...sched,
    });

    settlePendingLayout(store);

    expect(hasPendingLayout(store)).toBe(false);
    expect(history.undoLabel()).toBe('Tidy up');
    expect(store.expect(ids[0] as ShapeId).x).toBe(999);

    history.undo();

    // The shapes still exist and the layout was reverted.
    for (const id of ids) expect(store.get(id)).toBeDefined();
    expect(store.expect(ids[0] as ShapeId).x).toBe(0);
  });

  it('without settling, undo destroys the previous operation instead', () => {
    // This is what actually happened in the browser, pinned so the guard is
    // never quietly removed.
    setup();
    const sched = frozenScheduler();
    animateLayout(store, history, [{ id: ids[0] as ShapeId, to: { x: 999, y: 999 } }], {
      label: 'Tidy up',
      ...sched,
    });

    history.undo(); // the unguarded path

    // The shape creation got undone — every shape is gone.
    for (const id of ids) expect(store.get(id)).toBeUndefined();
  });

  it('settlePendingLayout is safe to call when nothing is running', () => {
    setup();
    const label = history.undoLabel();
    expect(() => settlePendingLayout(store)).not.toThrow();
    expect(history.undoLabel()).toBe(label);
  });

  it('settling is idempotent and does not double-record', () => {
    setup();
    const sched = frozenScheduler();
    animateLayout(store, history, [{ id: ids[1] as ShapeId, to: { x: 42, y: 42 } }], {
      label: 'Tidy up',
      ...sched,
    });
    settlePendingLayout(store);
    settlePendingLayout(store);
    settlePendingLayout(store);

    expect(history.undoLabel()).toBe('Tidy up');
    history.undo();
    expect(history.undoLabel()).toBe('Create shapes');
    expect(store.expect(ids[1] as ShapeId).x).toBe(200);
  });
});
