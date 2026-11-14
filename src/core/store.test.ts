import { describe, expect, it, vi } from 'vitest';
import { createEmptyDoc, createStore } from '@/core/store';
import type { GeoShape } from '@/core/types';

function makeGeo(overrides: Partial<GeoShape> = {}): Partial<GeoShape> & { type: 'geo' } {
  return { type: 'geo', ...overrides };
}

describe('createEmptyDoc', () => {
  it('returns a valid one-page doc with sensible defaults', () => {
    const doc = createEmptyDoc('My Board');
    expect(doc.title).toBe('My Board');
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]?.camera).toEqual({ cx: 0, cy: 0, mantissa: 1, decade: 0 });
    expect(doc.pages[0]?.background).toEqual({ kind: 'dots', step: 20, contrast: 0.5 });
    expect(doc.pages[0]?.shapes).toEqual({});
    expect(doc.assets).toEqual([]);
  });
});

describe('store.transact', () => {
  it('notifies listeners exactly once per transaction, even for many mutations', () => {
    const store = createStore(createEmptyDoc());
    const listener = vi.fn();
    store.subscribe(listener);

    store.transact('Tidy', (tx) => {
      for (let i = 0; i < 2000; i++) {
        tx.add(makeGeo());
      }
    });

    expect(listener).toHaveBeenCalledTimes(1);
    const tx = listener.mock.calls[0]?.[0];
    expect(tx.patches).toHaveLength(2000);
    expect(store.ordered()).toHaveLength(2000);
  });

  it('bumps version once per committed transaction', () => {
    const store = createStore(createEmptyDoc());
    const before = store.version;
    store.transact('Add', (tx) => tx.add(makeGeo()));
    expect(store.version).toBe(before + 1);
  });

  it('does not notify or bump version when nothing changed', () => {
    const store = createStore(createEmptyDoc());
    const listener = vi.fn();
    store.subscribe(listener);
    const before = store.version;
    store.transact('Noop', () => {
      /* no mutations */
    });
    expect(listener).not.toHaveBeenCalled();
    expect(store.version).toBe(before);
  });

  it('rolls back all mutations when fn throws', () => {
    const store = createStore(createEmptyDoc());
    const shape = store.transact('Seed', (tx) => tx.add(makeGeo({ x: 1, y: 2 })));
    const listener = vi.fn();
    store.subscribe(listener);
    const versionBefore = store.version;

    expect(() =>
      store.transact('Boom', (tx) => {
        tx.update(shape.id, { x: 999 });
        tx.add(makeGeo());
        throw new Error('kaboom');
      }),
    ).toThrow('kaboom');

    expect(listener).not.toHaveBeenCalled();
    expect(store.version).toBe(versionBefore);
    expect(store.ordered()).toHaveLength(1);
    expect(store.expect(shape.id).x).toBe(1);
  });

  it('joins nested transact calls into a single outer transaction', () => {
    const store = createStore(createEmptyDoc());
    const listener = vi.fn();
    store.subscribe(listener);

    store.transact('Outer', (tx) => {
      const a = tx.add(makeGeo());
      store.transact('Inner', (tx2) => {
        tx2.update(a.id, { x: 50 });
      });
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0].patches).toHaveLength(2); // add + update
  });

  it('rolls back the whole outer transaction if a nested call throws', () => {
    const store = createStore(createEmptyDoc());
    const listener = vi.fn();
    store.subscribe(listener);

    expect(() =>
      store.transact('Outer', (tx) => {
        tx.add(makeGeo());
        store.transact('Inner', () => {
          throw new Error('nested boom');
        });
      }),
    ).toThrow('nested boom');

    expect(listener).not.toHaveBeenCalled();
    expect(store.ordered()).toHaveLength(0);
  });
});

describe('Mutator.update', () => {
  it('records only keys that actually changed', () => {
    const store = createStore(createEmptyDoc());
    const shape = store.transact('Add', (tx) => tx.add(makeGeo({ x: 10, y: 20 })));

    let patchAfter: Record<string, unknown> | undefined;
    store.subscribe((tx) => {
      const p = tx.patches[0];
      if (p?.op === 'update') patchAfter = p.after;
    });

    store.transact('Move', (tx) => {
      tx.update(shape.id, { x: 10, y: 99 }); // x unchanged, y changed
    });

    expect(patchAfter).toEqual({ y: 99 });
    expect(store.expect(shape.id).y).toBe(99);
  });

  it('produces no patch when the update is a no-op', () => {
    const store = createStore(createEmptyDoc());
    const shape = store.transact('Add', (tx) => tx.add(makeGeo({ x: 10 })));
    const listener = vi.fn();
    store.subscribe(listener);

    store.transact('Move', (tx) => tx.update(shape.id, { x: 10 }));

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('Mutator.remove', () => {
  it('removes a shape and all its descendants as separate patches', () => {
    const store = createStore(createEmptyDoc());
    const { parent, child, grandchild } = store.transact('Seed', (tx) => {
      const parent = tx.add(makeGeo());
      const child = tx.add(makeGeo({ parent: parent.id }));
      const grandchild = tx.add(makeGeo({ parent: child.id }));
      return { parent, child, grandchild };
    });

    let removePatchCount = 0;
    store.subscribe((tx) => {
      removePatchCount = tx.patches.filter((p) => p.op === 'remove').length;
    });

    store.transact('Remove', (tx) => tx.remove(parent.id));

    expect(removePatchCount).toBe(3);
    expect(store.get(parent.id)).toBeUndefined();
    expect(store.get(child.id)).toBeUndefined();
    expect(store.get(grandchild.id)).toBeUndefined();
  });
});

describe('Mutator.reparent', () => {
  it('preserves world position when moving to a new parent', () => {
    // Shape x/y are WORLD coordinates, never parent-relative (see the
    // coordinate conventions at the top of core/types.ts). The renderer
    // reduces `shape.x - view.originX` in float64 to stay exact far from the
    // origin, and the spatial index buckets on world bounds, so a
    // parent-relative frame would break both. `parent` carries grouping,
    // clipping and selection semantics only.
    //
    // Reparenting therefore preserves world position by doing nothing to x/y.
    const store = createStore(createEmptyDoc());
    const { frameB, child } = store.transact('Seed', (tx) => {
      const frameA = tx.add({ type: 'frame', x: 100, y: 100 });
      const frameB = tx.add({ type: 'frame', x: 500, y: 50 });
      const child = tx.add(makeGeo({ parent: frameA.id, x: 10, y: 10 }));
      return { frameA, frameB, child };
    });

    store.transact('Reparent', (tx) => tx.reparent(child.id, frameB.id));

    const moved = store.expect(child.id);
    expect(moved.parent).toBe(frameB.id);
    expect(moved.x).toBe(10);
    expect(moved.y).toBe(10);
  });

  it('throws when reparenting a shape into its own descendant', () => {
    const store = createStore(createEmptyDoc());
    const { parent, child } = store.transact('Seed', (tx) => {
      const parent = tx.add(makeGeo());
      const child = tx.add(makeGeo({ parent: parent.id }));
      return { parent, child };
    });

    expect(() => store.transact('Bad reparent', (tx) => tx.reparent(parent.id, child.id))).toThrow();
  });
});

describe('Mutator.reorder', () => {
  it('rewrites only the moved shape\'s index, never renumbering siblings', () => {
    const store = createStore(createEmptyDoc());
    const { a, b, c } = store.transact('Seed', (tx) => {
      const a = tx.add(makeGeo());
      const b = tx.add(makeGeo());
      const c = tx.add(makeGeo());
      return { a, b, c };
    });
    const bIndexBefore = store.expect(b.id).index;
    const cIndexBefore = store.expect(c.id).index;

    store.transact('Send to back', (tx) => tx.reorder(a.id, 'back'));

    expect(store.expect(b.id).index).toBe(bIndexBefore);
    expect(store.expect(c.id).index).toBe(cIndexBefore);
    const ordered = store.ordered();
    expect(ordered[0]?.id).toBe(a.id);
    expect(ordered.map((s) => s.id)).toEqual([a.id, b.id, c.id]);
  });

  it('forward moves one step toward the front', () => {
    const store = createStore(createEmptyDoc());
    const { a, b, c } = store.transact('Seed', (tx) => {
      const a = tx.add(makeGeo());
      const b = tx.add(makeGeo());
      const c = tx.add(makeGeo());
      return { a, b, c };
    });

    store.transact('Forward', (tx) => tx.reorder(a.id, 'forward'));

    expect(store.ordered().map((s) => s.id)).toEqual([b.id, a.id, c.id]);
  });
});

describe('ordered / childrenOf', () => {
  it('sorts by fractional index', () => {
    const store = createStore(createEmptyDoc());
    const { a, b } = store.transact('Seed', (tx) => {
      const a = tx.add(makeGeo());
      const b = tx.add(makeGeo());
      return { a, b };
    });
    expect(store.ordered().map((s) => s.id)).toEqual([a.id, b.id]);
    expect(store.childrenOf(null).map((s) => s.id)).toEqual([a.id, b.id]);
  });
});

describe('store.applyPatches', () => {
  it('can apply and invert an update patch directly', () => {
    const store = createStore(createEmptyDoc());
    const shape = store.transact('Add', (tx) => tx.add(makeGeo({ x: 1 })));
    store.transact('Move', (tx) => tx.update(shape.id, { x: 42 }));
    const patches = store.get(shape.id) ? [{ op: 'update' as const, page: store.pageId, id: shape.id, before: { x: 1 }, after: { x: 42 } }] : [];

    store.applyPatches(patches, true);
    expect(store.expect(shape.id).x).toBe(1);

    store.applyPatches(patches, false);
    expect(store.expect(shape.id).x).toBe(42);
  });
});
