/**
 * Integration tests for the arrow <-> store sync, owned by the director.
 *
 * These cover a seam rather than a module: deleting a shape, undoing that
 * delete, and the interaction between the select tool's delete and the
 * arrow-sync listener. Both halves passed their own unit tests while the
 * combination was broken, which is exactly why this file exists.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createStore, createEmptyDoc, type Store } from '@/core/store';
import { createHistory, type History } from '@/core/history';
import { installArrowSync } from '@/tools/arrow';
import { deleteShapes } from '@/tools/select';
import { registerAllShapeUtils } from '@/render/shapes/register';
import type { ArrowShape, ShapeId } from '@/core/types';

registerAllShapeUtils();

function box(x: number, y: number) {
  return {
    type: 'geo' as const,
    geo: 'rect' as const,
    x,
    y,
    w: 160,
    h: 100,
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
      fontSize: 16,
      bold: false,
      italic: false,
      align: 'center' as const,
      valign: 'middle' as const,
      color: 't:ink' as const,
    },
  };
}

function boundArrow(a: ShapeId, b: ShapeId) {
  return {
    type: 'arrow' as const,
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    start: { kind: 'bound' as const, shape: a, anchor: { x: 0.5, y: 0.5 }, auto: true },
    end: { kind: 'bound' as const, shape: b, anchor: { x: 0.5, y: 0.5 }, auto: true },
    routing: 'elbow' as const,
    startHead: 'none' as const,
    endHead: 'arrow' as const,
    style: {
      stroke: 't:ink' as const,
      fill: 't:transparent' as const,
      fillStyle: 'none' as const,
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

describe('arrow sync', () => {
  let store: Store;
  let history: History;
  let dispose: () => void;
  let a: ShapeId;
  let b: ShapeId;
  let arrow: ShapeId;

  beforeEach(() => {
    store = createStore(createEmptyDoc());
    history = createHistory(store);
    dispose = installArrowSync(store);
    const made = store.transact('seed', (tx) => {
      const sa = tx.add(box(0, 0) as never);
      const sb = tx.add(box(500, 300) as never);
      const ar = tx.add(boundArrow(sa.id, sb.id) as never);
      return { a: sa.id, b: sb.id, arrow: ar.id };
    });
    a = made.a;
    b = made.b;
    arrow = made.arrow;
  });

  const endOf = (): ArrowShape['end'] => (store.expect(arrow) as ArrowShape).end;

  it('routes a newly added arrow', () => {
    const route = (store.expect(arrow) as ArrowShape).route ?? [];
    expect(route.length).toBeGreaterThan(1);
  });

  it('re-routes when a bound shape moves, with no explicit call', () => {
    const before = JSON.stringify((store.expect(arrow) as ArrowShape).route);
    store.transact('move', (tx) => tx.update(b, { y: -400 }));
    const after = JSON.stringify((store.expect(arrow) as ArrowShape).route);
    expect(after).not.toBe(before);
  });

  it('detaches a terminal when its shape is deleted', () => {
    deleteShapes(store, [b]);
    expect(store.get(b)).toBeUndefined();
    expect(endOf().kind).toBe('point');
  });

  it('RE-BINDS the terminal when the delete is undone', () => {
    // Regression. Two separate bugs conspired here:
    //  1. deleteShapes detached AFTER tx.remove, so the shapes were already
    //     gone and the in-transaction detach found nothing — the real detach
    //     came from the sync listener in a separate EPHEMERAL transaction that
    //     history never recorded.
    //  2. the sync listener classified patches by op, but undo applies the
    //     same patches inverted, so a 'remove' patch during undo (meaning
    //     "re-added") made it detach the arrow all over again.
    // Either one alone makes a binding unable to survive undo of its delete.
    deleteShapes(store, [b]);
    expect(endOf().kind).toBe('point');

    history.undo();

    expect(store.get(b)).toBeDefined();
    const end = endOf();
    expect(end.kind).toBe('bound');
    if (end.kind === 'bound') expect(end.shape).toBe(b);
    expect(((store.expect(arrow) as ArrowShape).route ?? []).length).toBeGreaterThan(1);
  });

  it('re-detaches on redo', () => {
    deleteShapes(store, [b]);
    history.undo();
    history.redo();
    expect(store.get(b)).toBeUndefined();
    expect(endOf().kind).toBe('point');
  });

  it('deleting a shape and detaching its arrows is ONE undo entry', () => {
    const label = history.undoLabel();
    deleteShapes(store, [b]);
    expect(history.undoLabel()).toBe('Delete');
    history.undo();
    // Back to exactly where we were: one undo, not two.
    expect(history.undoLabel()).toBe(label);
    expect(store.get(b)).toBeDefined();
  });

  it('leaves arrows alone when an unrelated shape is deleted', () => {
    const other = store.transact('extra', (tx) => tx.add(box(900, 900) as never).id);
    deleteShapes(store, [other]);
    expect(endOf().kind).toBe('bound');
  });

  it('cleans up its subscription', () => {
    dispose();
    const before = JSON.stringify((store.expect(arrow) as ArrowShape).route);
    store.transact('move', (tx) => tx.update(a, { x: -900 }));
    expect(JSON.stringify((store.expect(arrow) as ArrowShape).route)).toBe(before);
  });
});
