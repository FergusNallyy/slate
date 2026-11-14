import { describe, expect, it, vi } from 'vitest';
import { createEmptyDoc, createStore } from '@/core/store';
import { COALESCE_MS, createHistory } from '@/core/history';
import type { GeoShape } from '@/core/types';

function makeGeo(overrides: Partial<GeoShape> = {}): Partial<GeoShape> & { type: 'geo' } {
  return { type: 'geo', ...overrides };
}

describe('history recording via the store', () => {
  it('records a transact() as one undo entry and undo restores prior state', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    const shape = store.transact('Add', (tx) => tx.add(makeGeo({ x: 5 })));
    expect(history.canUndo()).toBe(true);
    expect(history.undoLabel()).toBe('Add');

    store.transact('Move', (tx) => tx.update(shape.id, { x: 50 }));
    expect(store.expect(shape.id).x).toBe(50);

    history.undo();
    expect(store.expect(shape.id).x).toBe(5);

    history.undo();
    expect(store.get(shape.id)).toBeUndefined();
    expect(history.canUndo()).toBe(false);
  });

  it('redo re-applies what undo removed', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const shape = store.transact('Add', (tx) => tx.add(makeGeo()));

    history.undo();
    expect(store.get(shape.id)).toBeUndefined();
    expect(history.canRedo()).toBe(true);

    history.redo();
    expect(store.get(shape.id)).toBeDefined();
    expect(history.canRedo()).toBe(false);
  });

  it('a new transaction clears the redo stack', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    store.transact('Add 1', (tx) => tx.add(makeGeo()));
    history.undo();
    expect(history.canRedo()).toBe(true);

    store.transact('Add 2', (tx) => tx.add(makeGeo()));
    expect(history.canRedo()).toBe(false);
  });

  it('ephemeral transactions (camera moves) never enter history', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    store.setCamera({ cx: 10, cy: 10, mantissa: 2, decade: 0 });
    expect(history.canUndo()).toBe(false);
  });

  it('a 2000-shape tidy done in one transact is a single undo step', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    store.transact('Tidy', (tx) => {
      for (let i = 0; i < 2000; i++) tx.add(makeGeo());
    });
    expect(store.ordered()).toHaveLength(2000);
    expect(history.canUndo()).toBe(true);

    history.undo();
    expect(store.ordered()).toHaveLength(0);
    expect(history.canUndo()).toBe(false);
  });

  it('removing a shape with descendants restores them all on undo', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const { parent, child } = store.transact('Seed', (tx) => {
      const parent = tx.add(makeGeo());
      const child = tx.add(makeGeo({ parent: parent.id }));
      return { parent, child };
    });

    store.transact('Remove', (tx) => tx.remove(parent.id));
    expect(store.ordered()).toHaveLength(0);

    history.undo();
    expect(store.get(parent.id)).toBeDefined();
    expect(store.get(child.id)).toBeDefined();
    expect(store.expect(child.id).parent).toBe(parent.id);
  });

  it('load() clears history', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    store.transact('Add', (tx) => tx.add(makeGeo()));
    expect(history.canUndo()).toBe(true);

    store.load(createEmptyDoc());
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
  });
});

describe('history.push coalescing', () => {
  it('merges transactions sharing a coalesceKey inside the window', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    const now = 1_000_000;
    history.push({ label: 'Drag', patches: [{ op: 'doc', before: {}, after: { title: 'a' } }], coalesceKey: 'drag:1', at: now });
    history.push({
      label: 'Drag',
      patches: [{ op: 'doc', before: {}, after: { title: 'b' } }],
      coalesceKey: 'drag:1',
      at: now + 100,
    });

    // Both merged into one entry: undoing once should revert both patches.
    expect(history.canUndo()).toBe(true);
    history.undo();
    expect(history.canUndo()).toBe(false);
  });

  it('does not merge when outside the coalesce window', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    const now = 2_000_000;
    history.push({ label: 'Drag', patches: [{ op: 'doc', before: {}, after: { title: 'a' } }], coalesceKey: 'drag:1', at: now });
    history.push({
      label: 'Drag',
      patches: [{ op: 'doc', before: {}, after: { title: 'b' } }],
      coalesceKey: 'drag:1',
      at: now + COALESCE_MS + 1,
    });

    expect(history.canUndo()).toBe(true);
    history.undo();
    expect(history.canUndo()).toBe(true); // second entry still present
    history.undo();
    expect(history.canUndo()).toBe(false);
  });

  it('does not merge when coalesceKey is null', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const now = 3_000_000;
    history.push({ label: 'A', patches: [{ op: 'doc', before: {}, after: { title: 'a' } }], coalesceKey: null, at: now });
    history.push({ label: 'B', patches: [{ op: 'doc', before: {}, after: { title: 'b' } }], coalesceKey: null, at: now + 1 });

    history.undo();
    expect(history.canUndo()).toBe(true);
    history.undo();
    expect(history.canUndo()).toBe(false);
  });

  it('does not merge when coalesceKeys differ', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const now = 4_000_000;
    history.push({ label: 'A', patches: [{ op: 'doc', before: {}, after: { title: 'a' } }], coalesceKey: 'x', at: now });
    history.push({ label: 'B', patches: [{ op: 'doc', before: {}, after: { title: 'b' } }], coalesceKey: 'y', at: now + 1 });

    history.undo();
    expect(history.canUndo()).toBe(true);
  });
});

describe('history.batch', () => {
  it('combines multiple store.transact calls into exactly one undo entry', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    history.batch('Multi-add', () => {
      store.transact('Add 1', (tx) => tx.add(makeGeo()));
      store.transact('Add 2', (tx) => tx.add(makeGeo()));
      store.transact('Add 3', (tx) => tx.add(makeGeo()));
    });

    expect(store.ordered()).toHaveLength(3);
    expect(history.undoLabel()).toBe('Multi-add');

    history.undo();
    expect(store.ordered()).toHaveLength(0);
    expect(history.canUndo()).toBe(false);
  });

  it('nested batches still produce one undo entry', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    history.batch('Outer', () => {
      store.transact('Add 1', (tx) => tx.add(makeGeo()));
      history.batch('Inner', () => {
        store.transact('Add 2', (tx) => tx.add(makeGeo()));
      });
    });

    expect(store.ordered()).toHaveLength(2);
    history.undo();
    expect(store.ordered()).toHaveLength(0);
    expect(history.canUndo()).toBe(false);
  });

  it('still records what succeeded before a later transact in the batch throws', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    expect(() =>
      history.batch('Partial', () => {
        store.transact('Add 1', (tx) => tx.add(makeGeo()));
        store.transact('Boom', () => {
          throw new Error('boom');
        });
      }),
    ).toThrow('boom');

    expect(store.ordered()).toHaveLength(1);
    expect(history.canUndo()).toBe(true);
    history.undo();
    expect(store.ordered()).toHaveLength(0);
  });
});

describe('history.ignore', () => {
  it('records nothing for transactions committed inside ignore()', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);

    history.ignore(() => {
      store.transact('Silent', (tx) => tx.add(makeGeo()));
    });

    expect(store.ordered()).toHaveLength(1);
    expect(history.canUndo()).toBe(false);
  });
});

describe('history.subscribe', () => {
  it('notifies on push, undo, redo, and clear', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const listener = vi.fn();
    history.subscribe(listener);

    store.transact('Add', (tx) => tx.add(makeGeo()));
    expect(listener).toHaveBeenCalledTimes(1);

    history.undo();
    expect(listener).toHaveBeenCalledTimes(2);

    history.redo();
    expect(listener).toHaveBeenCalledTimes(3);

    history.clear();
    expect(listener).toHaveBeenCalledTimes(4);
  });
});

describe('history limit', () => {
  it('drops the oldest entries once the limit is exceeded', () => {
    const store = createStore(createEmptyDoc());
    const history = createHistory(store, 3);

    const shapes = [];
    for (let i = 0; i < 5; i++) {
      shapes.push(store.transact(`Add ${i}`, (tx) => tx.add(makeGeo())));
    }

    // Only the last 3 adds should be undoable.
    expect(history.undoLabel()).toBe('Add 4');
    history.undo();
    history.undo();
    history.undo();
    expect(history.canUndo()).toBe(false);
    // The 2 oldest shapes should still be present (their adds were dropped from history).
    expect(store.ordered()).toHaveLength(2);
  });
});
