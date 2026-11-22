/**
 * Document store — the single source of truth, and the only legal way to mutate it.
 *
 * STUB. Owned by the `state` agent. Signatures frozen.
 *
 * Design rules that other modules depend on:
 *  - Every mutation happens inside transact(). Direct shape mutation is a bug;
 *    the tile cache and the spatial index learn what changed from the emitted
 *    patches, so a silent mutation shows up as stale pixels.
 *  - transact() is re-entrant-safe but not nested: a nested call joins the outer
 *    transaction rather than starting its own.
 *  - Listeners fire once per transaction, never per patch, so a 2,000-shape tidy
 *    is one notification.
 *  - The store keeps a live spatial index in sync; callers read it, never write it.
 */

import type {
  AssetRef,
  BackgroundStyle,
  Camera,
  Doc,
  Page,
  PageId,
  Patch,
  Rect,
  Shape,
  ShapeId,
  ShapeStyle,
  ShapeType,
  TextProps,
  Transaction,
} from '@/core/types';
import { DOC_VERSION } from '@/core/types';
import { byIndex, createBoardId, createPageId, createShapeId, indexBetween } from '@/core/ids';
import { createSpatialIndex } from '@/core/spatial';
import type { SpatialIndex } from '@/core/spatial';
import { getShapeUtil, hasShapeUtil } from '@/render/shapes/index';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

export type StoreListener = (tx: Transaction) => void;

export interface TransactOpts {
  /** Transactions sharing a non-null key inside the coalesce window merge in history. */
  coalesceKey?: string | null;
  /** Skipped by history (camera moves and the like). */
  ephemeral?: boolean;
}

export type ReorderTo = 'front' | 'back' | 'forward' | 'backward';

export interface Mutator {
  /** Assigns `id` and `index` when absent; `parent` defaults to null. */
  add(partial: Partial<Shape> & Pick<Shape, 'type'>): Shape;
  /** Shallow merge; only keys that actually changed are recorded. */
  update(id: ShapeId, patch: Partial<Shape>): void;
  updateMany(ids: readonly ShapeId[], patch: Partial<Shape>): void;
  /** Removes the shape and every descendant (one 'remove' patch each). */
  remove(id: ShapeId): void;
  /** Changes ONLY `parent`: x/y are world coordinates and never move. */
  reparent(id: ShapeId, parent: ShapeId | null): void;
  /** Rewrites one fractional index; siblings are never renumbered. */
  reorder(id: ShapeId, to: ReorderTo): void;
  /** Append to `doc.assets`, de-duplicated by id. */
  registerAsset(ref: AssetRef): void;
}

export interface Store {
  readonly doc: Doc;
  readonly page: Page;
  readonly pageId: PageId;
  /** Live spatial index of the current page. Callers read it, never write it. */
  readonly index: SpatialIndex;
  /** Bumped once per committed transaction. */
  readonly version: number;

  get(id: ShapeId): Shape | undefined;
  expect(id: ShapeId): Shape;
  /** Current page, ascending z-order. */
  ordered(): Shape[];
  /** Direct children of `parent` (null = page root), ascending z-order. */
  childrenOf(parent: ShapeId | null): Shape[];
  /** The shape itself first, then every descendant. Empty when `id` is unknown. */
  withDescendants(id: ShapeId): Shape[];

  transact<T>(label: string, fn: (tx: Mutator) => T, opts?: TransactOpts): T;

  setPage(id: PageId): void;
  addPage(name?: string): Page;
  removePage(id: PageId): void;
  renamePage(id: PageId, name: string): void;
  /** Ephemeral: never enters history. */
  setCamera(camera: Camera): void;
  setBackground(background: BackgroundStyle): void;

  subscribe(fn: StoreListener): () => void;
  /** Replace the whole document. Fires the reset hook so history clears. */
  load(doc: Doc): void;
  /** Used by undo/redo. Applies (or reverse-applies) patches; creates no history entry. */
  applyPatches(patches: readonly Patch[], invert: boolean): void;
}

/**
 * Private channel between the store and history.ts.
 *
 * History has to know which committed transactions were ephemeral and when the
 * document was replaced wholesale, but neither belongs on the public Store
 * surface: Transaction is a frozen type with no `ephemeral` field, and tools
 * must never be able to fire the reset hook. A WeakMap keyed by the store
 * keeps the channel reachable only to code that imports getStoreInternals,
 * leaves nothing on the store object to serialise, and lets the store be
 * garbage collected.
 */
export interface StoreInternals {
  isEphemeral(tx: Transaction): boolean;
  /** Called when load() replaces the document. Returns an unsubscribe. */
  onReset(fn: () => void): () => void;
}

const internalsByStore = new WeakMap<Store, StoreInternals>();

export function getStoreInternals(store: Store): StoreInternals {
  const internals = internalsByStore.get(store);
  if (!internals) throw new Error('getStoreInternals: not a store created by createStore()');
  return internals;
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

function defaultCamera(): Camera {
  return { cx: 0, cy: 0, mantissa: 1, decade: 0 };
}

function defaultBackground(): BackgroundStyle {
  return { kind: 'dots', step: 20, contrast: 0.5 };
}

function createPage(name: string): Page {
  return { id: createPageId(), name, shapes: {}, camera: defaultCamera(), background: defaultBackground() };
}

export function createEmptyDoc(title = 'Untitled'): Doc {
  const now = Date.now();
  return {
    version: DOC_VERSION,
    id: createBoardId(),
    title,
    pages: [createPage('Page 1')],
    assets: [],
    createdAt: now,
    modifiedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Per-type defaults (merged under whatever the caller supplies)
// ---------------------------------------------------------------------------

const baseDefaults = { x: 0, y: 0, w: 100, h: 100, rotation: 0, opacity: 1, locked: false, hidden: false };

function style(): ShapeStyle {
  return {
    stroke: 't:ink',
    fill: 't:accent3',
    fillStyle: 'none',
    strokeWidth: 'm',
    dash: 'solid',
    sketchiness: 0,
  };
}

function text(over: Partial<TextProps> = {}): TextProps {
  return {
    text: '',
    font: 'sans',
    fontSize: 18,
    bold: false,
    italic: false,
    align: 'center',
    valign: 'middle',
    color: 't:ink',
    ...over,
  };
}

function defaultsFor(type: ShapeType): Record<string, unknown> {
  switch (type) {
    case 'geo':
      return { ...baseDefaults, w: 160, h: 100, geo: 'rect', style: style(), label: text() };
    case 'draw':
      return { ...baseDefaults, w: 1, h: 1, points: [], style: style(), highlighter: false, closed: false };
    case 'text':
      return {
        ...baseDefaults,
        w: 100,
        h: 24,
        props: text({ align: 'left', valign: 'top', fontSize: 24 }),
        autoWidth: true,
      };
    case 'note':
      return {
        ...baseDefaults,
        w: 160,
        h: 160,
        props: text({ align: 'left', valign: 'top', fontSize: 20, font: 'hand' }),
        fill: 't:accent1',
      };
    case 'image':
      return {
        ...baseDefaults,
        w: 200,
        h: 150,
        asset: '',
        naturalW: 200,
        naturalH: 150,
        crop: { x: 0, y: 0, w: 1, h: 1 },
      };
    case 'line':
      return {
        ...baseDefaults,
        h: 1,
        kind: 'line',
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
        ],
        style: style(),
      };
    case 'arrow':
      return {
        ...baseDefaults,
        h: 0,
        start: { kind: 'point', x: 0, y: 0 },
        end: { kind: 'point', x: 100, y: 0 },
        routing: 'straight',
        startHead: 'none',
        endHead: 'arrow',
        style: style(),
        label: text({ fontSize: 16 }),
      };
    case 'frame':
      return {
        ...baseDefaults,
        w: 400,
        h: 300,
        name: 'Frame',
        background: null,
        fill: 't:surface',
        tidy: 'none',
        liveTidy: false,
        innerCamera: null,
      };
    case 'group':
      return { ...baseDefaults, w: 1, h: 1 };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b);
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bk = Object.keys(bo).filter((k) => bo[k] !== undefined);
  if (ak.length !== bk.length) return false;
  for (const k of ak) if (!deepEqual(ao[k], bo[k])) return false;
  return true;
}

function boundsOf(shape: Shape): Rect {
  if (hasShapeUtil(shape.type)) return getShapeUtil(shape.type).bounds(shape as never);
  return { x: shape.x, y: shape.y, w: shape.w, h: shape.h };
}

function invertPatch(p: Patch): Patch {
  switch (p.op) {
    case 'add':
      return { op: 'remove', page: p.page, shape: p.shape };
    case 'remove':
      return { op: 'add', page: p.page, shape: p.shape };
    case 'update':
      return { op: 'update', page: p.page, id: p.id, before: p.after, after: p.before };
    case 'camera':
      return { op: 'camera', page: p.page, before: p.after, after: p.before };
    case 'page':
      return { op: 'page', before: p.after, after: p.before, at: p.at };
    case 'doc':
      return { op: 'doc', before: p.after, after: p.before };
  }
}

/** Copy of `shape` with `values` merged in, dropping keys set to undefined. */
function withValues(shape: Shape, values: Partial<Shape>): Shape {
  const next = { ...shape, ...values } as Record<string, unknown>;
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  return next as unknown as Shape;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export function createStore(initialDoc: Doc): Store {
  let doc: Doc = initialDoc;
  if (doc.pages.length === 0) doc.pages.push(createPage('Page 1'));
  let pageId: PageId = (doc.pages[0] as Page).id;
  let page: Page = doc.pages[0] as Page;
  let version = 0;

  const index = createSpatialIndex();
  const listeners = new Set<StoreListener>();
  const resetHooks = new Set<() => void>();
  const ephemeralTxs = new WeakSet<Transaction>();

  // Derived caches over the current page. Rebuilt lazily, never part of Doc.
  let childIds: Map<ShapeId | null, ShapeId[]> | null = null;
  let topIndex = new Map<ShapeId | null, string>();

  function refreshPage(): void {
    const found = doc.pages.find((p) => p.id === pageId);
    page = found ?? (doc.pages[0] as Page);
    pageId = page.id;
  }

  function resetDerived(): void {
    childIds = null;
    topIndex = new Map();
  }

  function rebuildIndex(): void {
    index.clear();
    for (const s of Object.values(page.shapes)) index.set(s.id, boundsOf(s));
    resetDerived();
  }

  function pageById(id: PageId): Page | undefined {
    return id === pageId ? page : doc.pages.find((p) => p.id === id);
  }

  function children(): Map<ShapeId | null, ShapeId[]> {
    if (childIds) return childIds;
    const m = new Map<ShapeId | null, ShapeId[]>();
    for (const s of Object.values(page.shapes)) {
      const list = m.get(s.parent);
      if (list) list.push(s.id);
      else m.set(s.parent, [s.id]);
    }
    childIds = m;
    return m;
  }

  function childrenOf(parent: ShapeId | null): Shape[] {
    const ids = children().get(parent);
    if (!ids) return [];
    const out: Shape[] = [];
    for (const id of ids) {
      const s = page.shapes[id];
      if (s) out.push(s);
    }
    return out.sort(byIndex);
  }

  function topIndexOf(parent: ShapeId | null): string | null {
    const cached = topIndex.get(parent);
    if (cached !== undefined) return cached;
    let top: string | null = null;
    for (const id of children().get(parent) ?? []) {
      const s = page.shapes[id];
      if (s && (top === null || s.index > top)) top = s.index;
    }
    if (top !== null) topIndex.set(parent, top);
    return top;
  }

  function descendantsOf(id: ShapeId): Shape[] {
    if (!page.shapes[id]) return [];
    const out: Shape[] = [];
    const map = children();
    const stack: ShapeId[] = [id];
    const seen = new Set<ShapeId>();
    while (stack.length > 0) {
      const cur = stack.pop() as ShapeId;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const s = page.shapes[cur];
      if (!s) continue;
      out.push(s);
      const kids = map.get(cur);
      if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i] as ShapeId);
    }
    return out;
  }

  // -- the one place patches touch the document ------------------------------

  function applyPatch(p: Patch): void {
    switch (p.op) {
      case 'add': {
        const target = pageById(p.page);
        if (!target) return;
        target.shapes[p.shape.id] = p.shape;
        if (target === page) {
          index.set(p.shape.id, boundsOf(p.shape));
          if (childIds) {
            const list = childIds.get(p.shape.parent);
            if (!list) childIds.set(p.shape.parent, [p.shape.id]);
            else if (!list.includes(p.shape.id)) list.push(p.shape.id);
          }
          // UPDATE the cached top rather than dropping it. Dropping meant the
          // next append had to rescan every sibling to find the top index
          // again, making a bulk insert O(n^2) — measured at ~25 seconds for
          // 20,000 shapes, which is most of the way to the performance target
          // spent in bookkeeping. A cold cache is left cold, because without
          // a previous scan we cannot know this shape is actually the top.
          const top = topIndex.get(p.shape.parent);
          if (top !== undefined && p.shape.index > top) topIndex.set(p.shape.parent, p.shape.index);
        }
        return;
      }
      case 'remove': {
        const target = pageById(p.page);
        if (!target || !target.shapes[p.shape.id]) return;
        delete target.shapes[p.shape.id];
        if (target === page) {
          index.remove(p.shape.id);
          resetDerived();
        }
        return;
      }
      case 'update': {
        const target = pageById(p.page);
        const old = target?.shapes[p.id];
        if (!target || !old) return;
        const next = withValues(old, p.after);
        target.shapes[p.id] = next;
        if (target === page) {
          index.set(p.id, boundsOf(next));
          if ('parent' in p.after) childIds = null;
          if ('parent' in p.after || 'index' in p.after) topIndex = new Map();
        }
        return;
      }
      case 'camera': {
        const target = pageById(p.page);
        if (target) target.camera = p.after;
        return;
      }
      case 'page': {
        const id = (p.after ?? p.before)?.id;
        if (id === undefined) return;
        const at = doc.pages.findIndex((q) => q.id === id);
        if (p.after === null) {
          if (at >= 0) doc.pages.splice(at, 1);
          if (doc.pages.length === 0) doc.pages.push(createPage('Page 1'));
        } else {
          // Copy so later in-place edits (camera) never leak into the patch.
          const copy = { ...p.after };
          if (at >= 0) doc.pages[at] = copy;
          else doc.pages.splice(Math.min(Math.max(p.at, 0), doc.pages.length), 0, copy);
        }
        const previous = page;
        refreshPage();
        if (page.id !== previous.id) rebuildIndex();
        return;
      }
      case 'doc': {
        Object.assign(doc, p.after);
        return;
      }
    }
  }

  // -- listeners -------------------------------------------------------------

  function emit(label: string, patches: Patch[], coalesceKey: string | null, ephemeral: boolean): void {
    const tx: Transaction = { label, patches, coalesceKey, at: Date.now() };
    if (ephemeral) ephemeralTxs.add(tx);
    for (const fn of Array.from(listeners)) {
      try {
        fn(tx);
      } catch (err) {
        console.error('store listener threw', err);
      }
    }
  }

  // -- mutator ---------------------------------------------------------------

  function makeMutator(collected: Patch[]): Mutator {
    const run = (p: Patch): void => {
      applyPatch(p);
      collected.push(p);
    };

    const expectShape = (id: ShapeId): Shape => {
      const s = page.shapes[id];
      if (!s) throw new Error(`Shape not found: ${id}`);
      return s;
    };

    function update(id: ShapeId, patch: Partial<Shape>): void {
      const old = expectShape(id);
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      let changed = false;
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'id') continue;
        const prev = (old as unknown as Record<string, unknown>)[k];
        if (deepEqual(prev, v)) continue;
        before[k] = prev;
        after[k] = v;
        changed = true;
      }
      if (!changed) return;
      run({ op: 'update', page: pageId, id, before: before as Partial<Shape>, after: after as Partial<Shape> });
    }

    function remove(id: ShapeId): void {
      if (!page.shapes[id]) return;
      // Descendants first, so a reverse replay (undo) re-adds parents before children.
      for (const s of descendantsOf(id).reverse()) {
        run({ op: 'remove', page: pageId, shape: s });
      }
    }

    function reorder(id: ShapeId, to: ReorderTo): void {
      const s = expectShape(id);
      const sibs = childrenOf(s.parent);
      const at = sibs.findIndex((q) => q.id === id);
      let next: string;
      if (to === 'front') {
        if (at === sibs.length - 1) return;
        next = indexBetween(sibs[sibs.length - 1]?.index ?? null, null);
      } else if (to === 'back') {
        if (at === 0) return;
        next = indexBetween(null, sibs[0]?.index ?? null);
      } else if (to === 'forward') {
        if (at === sibs.length - 1) return;
        next = indexBetween(sibs[at + 1]?.index ?? null, sibs[at + 2]?.index ?? null);
      } else {
        if (at <= 0) return;
        next = indexBetween(sibs[at - 2]?.index ?? null, sibs[at - 1]?.index ?? null);
      }
      update(id, { index: next } as Partial<Shape>);
    }

    return {
      add(partial) {
        const parent = partial.parent ?? null;
        const id = partial.id ?? createShapeId();
        if (page.shapes[id]) throw new Error(`Shape already exists: ${id}`);
        const idx = partial.index ?? indexBetween(topIndexOf(parent), null);
        const shape = {
          ...defaultsFor(partial.type),
          ...partial,
          id,
          index: idx,
          parent,
        } as unknown as Shape;
        run({ op: 'add', page: pageId, shape });
        return shape;
      },
      update,
      updateMany(ids, patch) {
        for (const id of ids) if (page.shapes[id]) update(id, patch);
      },
      remove,
      reparent(id, parent) {
        const s = expectShape(id);
        if (parent !== null) {
          expectShape(parent);
          for (let cur: ShapeId | null = parent; cur !== null; cur = page.shapes[cur]?.parent ?? null) {
            if (cur === id) throw new Error('Cannot reparent a shape into itself or its own descendant');
          }
        }
        if (s.parent === parent) return;
        update(id, { parent } as Partial<Shape>);
      },
      reorder,
      registerAsset(ref) {
        if (doc.assets.some((a) => a.id === ref.id)) return;
        run({ op: 'doc', before: { assets: doc.assets }, after: { assets: [...doc.assets, ref] } });
      },
    };
  }

  // -- transact --------------------------------------------------------------

  let active: Mutator | null = null;

  function transact<T>(label: string, fn: (tx: Mutator) => T, opts: TransactOpts = {}): T {
    if (active) return fn(active); // nested: join the outer transaction

    const collected: Patch[] = [];
    const mutator = makeMutator(collected);
    active = mutator;
    let result: T;
    try {
      result = fn(mutator);
    } catch (err) {
      for (let i = collected.length - 1; i >= 0; i -= 1) applyPatch(invertPatch(collected[i] as Patch));
      active = null;
      throw err;
    }
    active = null;

    if (collected.length === 0) return result;
    version += 1;
    doc.modifiedAt = Date.now();
    emit(label, collected, opts.coalesceKey ?? null, opts.ephemeral === true);
    return result;
  }

  /** Apply store-level patches (pages, camera, history replay) as one notification. */
  function commit(label: string, patches: Patch[], ephemeral: boolean, bump = true): void {
    if (patches.length === 0) return;
    for (const p of patches) applyPatch(p);
    if (bump) version += 1;
    // Moving the camera is not modifying the board. Bumping modifiedAt for it
    // makes merely looking at a board -- panning, or presenting it -- appear
    // as an edit, which re-sorts the gallery and regenerates thumbnails.
    if (!patches.every((p) => p.op === 'camera')) doc.modifiedAt = Date.now();
    emit(label, patches, null, ephemeral);
  }

  function requirePage(id: PageId): Page {
    const p = doc.pages.find((q) => q.id === id);
    if (!p) throw new Error(`Page not found: ${id}`);
    return p;
  }

  const store: Store = {
    get doc() {
      return doc;
    },
    get page() {
      return page;
    },
    get pageId() {
      return pageId;
    },
    get index() {
      return index;
    },
    get version() {
      return version;
    },

    get: (id) => page.shapes[id],
    expect(id) {
      const s = page.shapes[id];
      if (!s) throw new Error(`Shape not found: ${id}`);
      return s;
    },
    ordered: () => Object.values(page.shapes).sort(byIndex),
    childrenOf,
    withDescendants: descendantsOf,

    transact,

    setPage(id) {
      if (id === pageId) return;
      if (!doc.pages.some((p) => p.id === id)) return;
      pageId = id;
      refreshPage();
      rebuildIndex();
      version += 1;
      emit('Switch page', [], null, true);
    },
    addPage(name) {
      const created = createPage(name ?? `Page ${doc.pages.length + 1}`);
      commit('Add page', [{ op: 'page', before: null, after: created, at: doc.pages.length }], false);
      return requirePage(created.id);
    },
    removePage(id) {
      if (doc.pages.length <= 1) throw new Error('Cannot remove the last page');
      const at = doc.pages.findIndex((p) => p.id === id);
      if (at < 0) throw new Error(`Page not found: ${id}`);
      const removed = doc.pages[at] as Page;
      if (id === pageId) {
        const neighbour = (doc.pages[at + 1] ?? doc.pages[at - 1]) as Page;
        pageId = neighbour.id;
        refreshPage();
        rebuildIndex();
      }
      commit('Delete page', [{ op: 'page', before: { ...removed }, after: null, at }], false);
    },
    renamePage(id, name) {
      const target = requirePage(id);
      if (target.name === name) return;
      const at = doc.pages.indexOf(target);
      commit('Rename page', [{ op: 'page', before: { ...target }, after: { ...target, name }, at }], false);
    },
    setCamera(camera) {
      if (deepEqual(page.camera, camera)) return;
      // Camera moves don't change shapes, so they don't bump `version`:
      // the renderer re-sorts its draw list whenever `version` moves.
      commit('Camera', [{ op: 'camera', page: pageId, before: page.camera, after: camera }], true, false);
    },
    setBackground(background) {
      if (deepEqual(page.background, background)) return;
      const at = doc.pages.indexOf(page);
      commit('Background', [{ op: 'page', before: { ...page }, after: { ...page, background }, at }], false);
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    load(next) {
      if (next.pages.length === 0) next.pages.push(createPage('Page 1'));
      doc = next;
      pageId = (doc.pages[0] as Page).id;
      refreshPage();
      rebuildIndex();
      version += 1;
      for (const fn of Array.from(resetHooks)) fn();
      emit('Load', [], null, true);
    },

    applyPatches(patches, invert) {
      if (patches.length === 0) return;
      const effective = invert ? patches.slice().reverse().map(invertPatch) : patches.slice();
      commit(invert ? 'Undo' : 'Redo', effective, false);
    },
  };

  internalsByStore.set(store, {
    isEphemeral: (tx) => ephemeralTxs.has(tx),
    onReset(fn) {
      resetHooks.add(fn);
      return () => {
        resetHooks.delete(fn);
      };
    },
  });

  rebuildIndex();
  return store;
}
