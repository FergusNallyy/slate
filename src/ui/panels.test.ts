// @vitest-environment jsdom

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createStore, createEmptyDoc } from '@/core/store';
import type { Store } from '@/core/store';
import { createHistory } from '@/core/history';
import { indicesAfter } from '@/core/ids';
import type { History } from '@/core/history';
import type { Camera, Rect, Shape, ShapeId } from '@/core/types';
import type { Editor } from '@/editor';
import {
  MINIMAP_MAX_SHAPES,
  centreForPointer,
  clampIndicator,
  dragCamera,
  fitMinimap,
  mountMinimap,
  minimapToWorld,
  dustGrid,
  pickDrawList,
  rectToMinimap,
  viewportWorldRect,
  worldToMinimap,
} from '@/ui/minimap';
import type { DrawItem } from '@/ui/minimap';
import {
  addPageOp,
  cloneShapes,
  deletePage,
  dropSlotFromX,
  duplicatePage,
  movePage,
  mountPages,
  renamePageOp,
  reorderIds,
  slotToIndex,
} from '@/ui/pages';
import {
  LAYER_ROW_HEIGHT,
  applyDrop,
  buildLayerRows,
  computeWindow,
  dropZoneAt,
  isLayerRelevant,
  layerLabel,
  mountLayers,
  planDrop,
  poolSizeFor,
} from '@/ui/layers';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Fixture {
  store: Store;
  history: History;
  editor: Editor;
  host: HTMLElement;
  toasts: string[];
  /** Live subscriber count across store and selection. */
  listeners: () => number;
}

function setup(): Fixture {
  const store = createStore(createEmptyDoc());
  const history = createHistory(store);
  const host = document.createElement('div');
  document.body.append(host);
  const toasts: string[] = [];

  let live = 0;
  const origSub = store.subscribe.bind(store);
  store.subscribe = (fn) => {
    live += 1;
    const off = origSub(fn);
    return () => {
      live -= 1;
      off();
    };
  };

  let ids: ShapeId[] = [];
  const selListeners = new Set<() => void>();
  const fire = (): void => selListeners.forEach((f) => f());
  const selection = {
    get ids() {
      return ids;
    },
    get shapes() {
      return ids.map((id) => store.expect(id));
    },
    bounds: null,
    rotation: 0,
    get isEmpty() {
      return ids.length === 0;
    },
    set(next: readonly ShapeId[]) {
      ids = [...next];
      fire();
    },
    add() {},
    remove() {},
    toggle(id: ShapeId) {
      ids = ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id];
      fire();
    },
    clear() {
      ids = [];
      fire();
    },
    selectAll() {},
    has: (id: ShapeId) => ids.includes(id),
    subscribe(fn: () => void) {
      live += 1;
      selListeners.add(fn);
      return () => {
        live -= 1;
        selListeners.delete(fn);
      };
    },
  };

  const editor = {
    store,
    history,
    selection,
    host,
    vw: 800,
    vh: 600,
    get camera() {
      return store.page.camera;
    },
    setCamera(cam: Camera) {
      store.setCamera(cam);
    },
    toast: (m: string) => toasts.push(m),
    zoomToShapes: vi.fn(),
  } as unknown as Editor;

  return { store, history, editor, host, toasts, listeners: () => live };
}

function addGeo(store: Store, over: Partial<Shape> = {}): Shape {
  return store.transact('seed', (tx) =>
    tx.add({ type: 'geo', geo: 'rect', x: 0, y: 0, w: 100, h: 100, ...over } as Partial<Shape> & Pick<Shape, 'type'>),
  );
}

function addMany(store: Store, n: number): void {
  store.transact('seed many', (tx) => {
    // Explicit indices: the store's default is O(n) per add, which makes a 20k seed quadratic.
    const idx = indicesAfter(null, n);
    for (let i = 0; i < n; i += 1) {
      tx.add({ index: idx[i], type: 'geo', geo: 'rect', x: (i % 200) * 120, y: Math.floor(i / 200) * 120, w: 100, h: 100 } as Partial<Shape> &
        Pick<Shape, 'type'>);
    }
  });
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function ptr(type: string, init: { x?: number; y?: number; id?: number } = {}): Event {
  const opts = { bubbles: true, cancelable: true, clientX: init.x ?? 0, clientY: init.y ?? 0, button: 0 };
  const e = typeof PointerEvent === 'function' ? new PointerEvent(type, { ...opts, pointerId: init.id ?? 1 }) : new MouseEvent(type, opts);
  return e;
}

// jsdom has no canvas; the minimap treats a null context as "draw nothing".
HTMLCanvasElement.prototype.getContext = (() => null) as never;

afterEach(() => {
  document.body.innerHTML = '';
});

// ---------------------------------------------------------------------------
// Minimap maths
// ---------------------------------------------------------------------------

const VIEW: Rect = { x: 0, y: 0, w: 800, h: 600 };

describe('minimap mapping', () => {
  it('fits content into the box and centres it', () => {
    const m = fitMinimap({ x: 1000, y: 2000, w: 400, h: 200 }, VIEW, 200, 140);
    // availW 184 / 400 = 0.46 ; availH 124 / 200 = 0.62 -> width limits
    expect(m.scale).toBeCloseTo(0.46, 10);
    const c = worldToMinimap(m, { x: 1200, y: 2100 });
    expect(c.x).toBeCloseTo(100, 10);
    expect(c.y).toBeCloseTo(70, 10);
    const tl = worldToMinimap(m, { x: 1000, y: 2000 });
    expect(tl.x).toBeCloseTo(8, 10);
  });

  it('is exact for a board sitting at 1e9', () => {
    const content: Rect = { x: 1e9, y: 1e9 + 500, w: 1000, h: 500 };
    const m = fitMinimap(content, VIEW, 200, 140);
    expect(m.scale).toBeCloseTo(0.184, 10);
    const tl = worldToMinimap(m, { x: content.x, y: content.y });
    const br = worldToMinimap(m, { x: content.x + content.w, y: content.y + content.h });
    expect(tl.x).toBeCloseTo(8, 6);
    expect(br.x).toBeCloseTo(192, 6);
    expect(br.y - tl.y).toBeCloseTo(500 * 0.184, 6);
    const back = minimapToWorld(m, worldToMinimap(m, { x: 1e9 + 123.5, y: 1e9 + 777.25 }));
    expect(back.x).toBeCloseTo(1e9 + 123.5, 6);
    expect(back.y).toBeCloseTo(1e9 + 777.25, 6);
  });

  it('copes with a single zero-size shape', () => {
    const m = fitMinimap({ x: 5e8, y: -5e8, w: 0, h: 0 }, VIEW, 200, 140);
    expect(Number.isFinite(m.scale)).toBe(true);
    expect(m.scale).toBeGreaterThan(0);
    const c = worldToMinimap(m, { x: 5e8, y: -5e8 });
    expect(c).toEqual({ x: 100, y: 70 });
  });

  it('fits a single normal shape', () => {
    const m = fitMinimap({ x: 0, y: 0, w: 100, h: 100 }, VIEW, 200, 140);
    expect(m.scale).toBeCloseTo(1.24, 10);
  });

  it('copes with enormous content', () => {
    const m = fitMinimap({ x: -1e12, y: -1e12, w: 2e12, h: 2e12 }, VIEW, 200, 140);
    expect(m.scale).toBeGreaterThan(0);
    expect(worldToMinimap(m, { x: 0, y: 0 }).x).toBeCloseTo(100, 6);
  });

  it('falls back to the viewport for an empty board', () => {
    const m = fitMinimap(null, VIEW, 200, 140);
    expect(worldToMinimap(m, { x: 400, y: 300 })).toEqual({ x: 100, y: 70 });
    expect(Number.isFinite(fitMinimap({ x: NaN, y: 0, w: 1, h: 1 }, VIEW, 200, 140).scale)).toBe(true);
  });

  it('derives the viewport rect from a mantissa/decade camera', () => {
    const cam: Camera = { cx: 1e9, cy: 0, mantissa: 2, decade: 0 };
    const r = viewportWorldRect(cam, 800, 600);
    expect(r.w).toBe(400);
    expect(r.h).toBe(300);
    expect(r.x).toBe(1e9 - 200);
    const z: Camera = { cx: 0, cy: 0, mantissa: 5, decade: 6 };
    expect(viewportWorldRect(z, 800, 600).w).toBeCloseTo(800 / 5e6, 12);
  });

  it('maps rects', () => {
    const m = fitMinimap({ x: 0, y: 0, w: 100, h: 100 }, VIEW, 200, 140);
    const r = rectToMinimap(m, { x: 0, y: 0, w: 50, h: 50 });
    expect(r.w).toBeCloseTo(62, 10);
  });
});

describe('viewport indicator and drag maths', () => {
  it('clips a partly visible rect', () => {
    const i = clampIndicator({ x: -20, y: 10, w: 60, h: 50 }, 200, 140);
    expect(i).toEqual({ x: 0, y: 10, w: 40, h: 50, offscreen: false });
  });

  it('pins an off-map viewport as a marker at the nearest edge', () => {
    const i = clampIndicator({ x: 500, y: 30, w: 40, h: 40 }, 200, 140);
    expect(i.offscreen).toBe(true);
    expect(i.x + i.w).toBeLessThanOrEqual(200);
    expect(i.x).toBeGreaterThan(150);
    const left = clampIndicator({ x: -900, y: -900, w: 10, h: 10 }, 200, 140);
    expect(left.x).toBe(0);
    expect(left.y).toBe(0);
  });

  it('a click centres the camera at the pointer, keeping zoom', () => {
    const m = fitMinimap({ x: 0, y: 0, w: 1000, h: 1000 }, VIEW, 200, 140);
    const cam: Camera = { cx: 0, cy: 0, mantissa: 3, decade: 0 };
    const next = dragCamera(cam, m, { x: 100, y: 70 });
    expect(next.cx).toBeCloseTo(500, 8);
    expect(next.cy).toBeCloseTo(500, 8);
    expect(next.mantissa).toBe(3);
    expect(next.decade).toBe(0);
  });

  it('dragging by a corner does not snap the centre to the cursor', () => {
    const m = fitMinimap({ x: 0, y: 0, w: 1000, h: 1000 }, VIEW, 200, 140);
    const c0 = centreForPointer(m, { x: 120, y: 80 }, { x: 10, y: 5 });
    const c1 = centreForPointer(m, { x: 110, y: 75 });
    expect(c0.x).toBeCloseTo(c1.x, 10);
    expect(c0.y).toBeCloseTo(c1.y, 10);
  });

  it('dragging by dx minimap px moves the camera dx / scale world units', () => {
    const m = fitMinimap({ x: 1e9, y: 1e9, w: 1000, h: 1000 }, VIEW, 200, 140);
    const cam: Camera = { cx: 1e9 + 500, cy: 1e9 + 500, mantissa: 1, decade: 0 };
    const start = rectToMinimap(m, viewportWorldRect(cam, 800, 600));
    const grab = { x: 3, y: -2 };
    const p0 = { x: start.x + start.w / 2 + grab.x, y: start.y + start.h / 2 + grab.y };
    const a = dragCamera(cam, m, p0, grab);
    expect(a.cx).toBeCloseTo(cam.cx, 6);
    const b = dragCamera(cam, m, { x: p0.x + 20, y: p0.y }, grab);
    expect(b.cx - cam.cx).toBeCloseTo(20 / m.scale, 6);
    expect(b.cy).toBeCloseTo(cam.cy, 6);
  });
});

describe('minimap draw list', () => {
  const item = (id: string, w: number, h = w): DrawItem => ({ id, bounds: { x: 0, y: 0, w, h }, frame: false });

  it('skips shapes under a pixel and orders largest first', () => {
    const list = pickDrawList([item('a', 10), item('dust', 0.4), item('b', 50), item('c', 30)], 1);
    expect(list.map((i) => i.id)).toEqual(['b', 'c', 'a']);
  });

  it('keeps a thin long line', () => {
    expect(pickDrawList([{ id: 'l', bounds: { x: 0, y: 0, w: 200, h: 0 }, frame: false }], 1)).toHaveLength(1);
  });

  it('caps the count and drops the smallest', () => {
    const items = Array.from({ length: 5000 }, (_, i) => item('s' + i, 2 + (i % 50)));
    const list = pickDrawList(items, 1);
    expect(list).toHaveLength(MINIMAP_MAX_SHAPES);
    const smallestKept = Math.min(...list.map((i) => i.bounds.w));
    expect(smallestKept).toBeGreaterThanOrEqual(2 + 10);
  });

  it('counts sub-pixel shapes into the pixel under their centre', () => {
    // 1 world unit = 1 map px, map centred on the origin.
    const m = { cx: 0, cy: 0, scale: 1, w: 20, h: 10 };
    const at = (id: string, x: number, y: number): DrawItem => ({ id, bounds: { x, y, w: 0.2, h: 0.2 }, frame: false });
    const grid = dustGrid([at('a', 0, 0), at('b', 0.3, 0.3), at('c', -10, -5), at('off', 500, 0)], m, 20, 10);
    expect(grid.length).toBe(200);
    expect(grid[5 * 20 + 10]).toBe(2); // a and b share the centre pixel
    expect(grid[0]).toBe(1); // c lands top-left
    expect(Array.from(grid).reduce((s, n) => s + n, 0)).toBe(3); // off-map dropped
  });
});

describe('mountMinimap', () => {
  it('positions the viewport rect and follows the camera', async () => {
    const f = setup();
    addGeo(f.store, { x: 0, y: 0, w: 1000, h: 1000 });
    const mm = mountMinimap(f.host, f.editor, { width: 200, height: 140 });
    const vp = mm.el.querySelector('.mm-viewport') as HTMLElement;
    const before = vp.style.transform;
    expect(before).toMatch(/translate/);
    f.editor.setCamera({ cx: 900, cy: 900, mantissa: 1, decade: 0 });
    await wait(60);
    expect(vp.style.transform).not.toBe(before);
    mm.destroy();
  });

  it('click centres, drag pans, and pointer events do not reach the host', () => {
    const f = setup();
    addGeo(f.store, { x: 0, y: 0, w: 1000, h: 1000 });
    const mm = mountMinimap(f.host, f.editor, { width: 200, height: 140 });
    const hostSeen = vi.fn();
    f.host.addEventListener('pointerdown', hostSeen);
    f.host.addEventListener('pointermove', hostSeen);
    mm.el.dispatchEvent(ptr('pointerdown', { x: 100, y: 70 }));
    expect(f.editor.camera.cx).toBeCloseTo(500, 4);
    mm.el.dispatchEvent(ptr('pointermove', { x: 120, y: 70 }));
    expect(f.editor.camera.cx).toBeGreaterThan(500);
    const moved = f.editor.camera.cx;
    mm.el.dispatchEvent(ptr('pointerup', { x: 120, y: 70 }));
    mm.el.dispatchEvent(ptr('pointermove', { x: 160, y: 70 }));
    expect(f.editor.camera.cx).toBe(moved);
    expect(hostSeen).not.toHaveBeenCalled();
    mm.destroy();
  });

  it('does not take focus on mouse-down', () => {
    const f = setup();
    const mm = mountMinimap(f.host, f.editor);
    const e = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    mm.el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    mm.destroy();
  });

  it('destroy removes listeners and later store changes do not touch the DOM', async () => {
    const f = setup();
    addGeo(f.store, { x: 0, y: 0, w: 1000, h: 1000 });
    const base = f.listeners();
    const mm = mountMinimap(f.host, f.editor);
    expect(f.listeners()).toBeGreaterThan(base);
    const vp = mm.el.querySelector('.mm-viewport') as HTMLElement;
    const root = mm.el;
    mm.destroy();
    expect(f.listeners()).toBe(base);
    expect(f.host.contains(root)).toBe(false);
    const snapshot = vp.outerHTML;
    const spy = vi.spyOn(root, 'querySelector');
    f.editor.setCamera({ cx: 5000, cy: 5000, mantissa: 1, decade: 0 });
    addGeo(f.store, { x: 5000, y: 5000 });
    f.editor.selection.set([]);
    await wait(200);
    expect(vp.outerHTML).toBe(snapshot);
    expect(spy).not.toHaveBeenCalled();
    mm.destroy(); // idempotent
  });

  it('throttles redraws on a burst of changes', async () => {
    const f = setup();
    const mm = mountMinimap(f.host, f.editor);
    const canvas = mm.el.querySelector('canvas') as HTMLCanvasElement;
    const getCtx = vi.spyOn(canvas, 'getContext');
    for (let i = 0; i < 30; i += 1) addGeo(f.store, { x: i * 10 });
    await wait(300);
    expect(getCtx.mock.calls.length).toBeLessThanOrEqual(2);
    mm.destroy();
  });
});

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

describe('page operations', () => {
  it('adds a page and makes it current', () => {
    const f = setup();
    const p = addPageOp(f.store);
    expect(f.store.doc.pages).toHaveLength(2);
    expect(f.store.pageId).toBe(p.id);
  });

  it('renames, trimming and refusing blanks', () => {
    const f = setup();
    const id = f.store.pageId;
    expect(renamePageOp(f.store, id, '  Plans  ')).toBe(true);
    expect(f.store.page.name).toBe('Plans');
    expect(renamePageOp(f.store, id, '   ')).toBe(false);
    expect(renamePageOp(f.store, id, 'Plans')).toBe(false);
    expect(f.store.page.name).toBe('Plans');
  });

  it('refuses to delete the last page and never reaches the store', async () => {
    const f = setup();
    const spy = vi.spyOn(f.store, 'removePage');
    const confirm = vi.fn(() => true);
    expect(await deletePage(f.store, f.store.pageId, confirm)).toBe('refused-last');
    expect(spy).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(f.store.doc.pages).toHaveLength(1);
  });

  it('deletes an empty page without asking', async () => {
    const f = setup();
    const second = f.store.addPage();
    const confirm = vi.fn(() => false);
    expect(await deletePage(f.store, second.id, confirm)).toBe('deleted');
    expect(confirm).not.toHaveBeenCalled();
    expect(f.store.doc.pages).toHaveLength(1);
  });

  it('confirms before deleting a non-empty page', async () => {
    const f = setup();
    addGeo(f.store);
    const first = f.store.pageId;
    f.store.addPage();
    const no = vi.fn((_m: string) => false);
    expect(await deletePage(f.store, first, no)).toBe('cancelled');
    expect(no).toHaveBeenCalledTimes(1);
    expect(no.mock.calls[0]?.[0]).toContain('1 shape');
    expect(f.store.doc.pages).toHaveLength(2);
    expect(await deletePage(f.store, first)).toBe('cancelled'); // no confirm fn: fail safe
    expect(f.store.doc.pages).toHaveLength(2);
    expect(await deletePage(f.store, first, async () => true)).toBe('deleted');
    expect(f.store.doc.pages).toHaveLength(1);
  });

  it('duplicates with fresh ids, remapped parents and bindings, in one undo entry', () => {
    const f = setup();
    const frame = addGeo(f.store, { type: 'frame', name: 'F' } as Partial<Shape>);
    const child = addGeo(f.store, { parent: frame.id });
    const arrow = f.store.transact('arrow', (tx) =>
      tx.add({
        type: 'arrow',
        start: { kind: 'bound', shape: child.id, anchor: { x: 0.5, y: 0.5 }, auto: true },
        end: { kind: 'point', x: 5, y: 5 },
      } as unknown as Partial<Shape> & Pick<Shape, 'type'>),
    );
    const undoDepth = f.history.canUndo();
    const copy = duplicatePage(f.store, f.store.pageId);
    expect(undoDepth).toBe(true);
    expect(copy).not.toBeNull();
    expect(f.store.doc.pages.map((p) => p.name)).toEqual(['Page 1', 'Page 1 copy']);
    expect(f.store.pageId).toBe(copy?.id);
    const shapes = Object.values(copy?.shapes ?? {});
    expect(shapes).toHaveLength(3);
    for (const s of shapes) expect([frame.id, child.id, arrow.id]).not.toContain(s.id);
    const newFrame = shapes.find((s) => s.type === 'frame') as Shape;
    const newChild = shapes.find((s) => s.type === 'geo') as Shape;
    const newArrow = shapes.find((s) => s.type === 'arrow') as Extract<Shape, { type: 'arrow' }>;
    expect(newChild.parent).toBe(newFrame.id);
    expect(newArrow.start.kind === 'bound' && newArrow.start.shape).toBe(newChild.id);
    // original untouched
    expect(f.store.doc.pages[0]?.shapes[child.id]?.parent).toBe(frame.id);
    f.history.undo();
    expect(f.store.doc.pages).toHaveLength(1);
  });

  it('cloneShapes leaves cross-page links alone', () => {
    const f = setup();
    const a = addGeo(f.store, { link: { kind: 'shape', target: 'elsewhere', page: 'p_other' } } as Partial<Shape>);
    const out = cloneShapes({ [a.id]: a }, 'src', 'dst');
    expect(Object.values(out)[0]?.link).toEqual({ kind: 'shape', target: 'elsewhere', page: 'p_other' });
  });

  it('moves a page, keeps the active page, and undoes in one step', () => {
    const f = setup();
    const a = f.store.pageId;
    const b = f.store.addPage().id;
    const c = f.store.addPage().id;
    f.store.setPage(a);
    addGeo(f.store);
    expect(movePage(f.store, a, 2)).toBe(true);
    expect(f.store.doc.pages.map((p) => p.id)).toEqual([b, c, a]);
    expect(f.store.pageId).toBe(a);
    expect(Object.keys(f.store.page.shapes)).toHaveLength(1);
    f.history.undo();
    expect(f.store.doc.pages.map((p) => p.id)).toEqual([a, b, c]);
    expect(movePage(f.store, a, 0)).toBe(false);
  });

  it('slot maths', () => {
    expect(reorderIds(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(reorderIds(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(dropSlotFromX([10, 30, 50], 5)).toBe(0);
    expect(dropSlotFromX([10, 30, 50], 35)).toBe(2);
    expect(dropSlotFromX([10, 30, 50], 99)).toBe(3);
    expect(slotToIndex(0, 3)).toBe(2);
    expect(slotToIndex(2, 0)).toBe(0);
    expect(slotToIndex(1, 2)).toBe(1);
  });
});

describe('mountPages', () => {
  it('renders a tab per page and marks the active one', () => {
    const f = setup();
    f.store.addPage('Second');
    const p = mountPages(f.host, f.editor);
    const tabs = p.el.querySelectorAll('[role=tab]');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false');
    expect(tabs[1]?.textContent).toBe('Second');
    p.destroy();
  });

  it('clicking a tab switches page', () => {
    const f = setup();
    const second = f.store.addPage('Second');
    const p = mountPages(f.host, f.editor);
    const tab = p.el.querySelectorAll('.pg-tab')[1] as HTMLElement;
    tab.dispatchEvent(ptr('pointerdown', { x: 10 }));
    tab.dispatchEvent(ptr('pointerup', { x: 10 }));
    expect(f.store.pageId).toBe(second.id);
    expect(p.el.querySelectorAll('[aria-selected=true]')[0]?.textContent).toBe('Second');
    p.destroy();
  });

  it('inline rename: Enter commits, Escape cancels', () => {
    const f = setup();
    const p = mountPages(f.host, f.editor);
    p.rename();
    let input = p.el.querySelector('input') as HTMLInputElement;
    input.value = 'Roadmap';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(f.store.page.name).toBe('Roadmap');
    expect(p.el.querySelector('input')).toBeNull();
    expect(p.el.querySelector('.pg-name')?.textContent).toBe('Roadmap');

    p.rename();
    input = p.el.querySelector('input') as HTMLInputElement;
    input.value = 'Nope';
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    input.dispatchEvent(esc);
    document.removeEventListener('keydown', seen);
    expect(f.store.page.name).toBe('Roadmap');
    expect(p.el.querySelector('input')).toBeNull();
    expect(seen).not.toHaveBeenCalled(); // typing never reaches board shortcuts
    p.destroy();
  });

  it('the delete button refuses on the last page with a message', () => {
    const f = setup();
    const p = mountPages(f.host, f.editor);
    const del = p.el.querySelector('[aria-label="Delete page"]') as HTMLButtonElement;
    expect(del.getAttribute('aria-disabled')).toBe('true');
    del.click();
    expect(f.store.doc.pages).toHaveLength(1);
    return wait(0).then(() => {
      expect(f.toasts.length).toBe(1);
      p.destroy();
    });
  });

  it('delete of a non-empty page goes through the confirm option', async () => {
    const f = setup();
    addGeo(f.store);
    f.store.addPage();
    const confirm = vi.fn(() => false);
    const p = mountPages(f.host, f.editor, { confirm });
    (p.el.querySelector('[aria-label="Add page"]') as HTMLButtonElement).click();
    expect(f.store.doc.pages).toHaveLength(3);
    f.store.setPage(f.store.doc.pages[0]?.id as string);
    (p.el.querySelector('[aria-label="Delete page"]') as HTMLButtonElement).click();
    await wait(0);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(f.store.doc.pages).toHaveLength(3);
    p.destroy();
  });

  it('has accessible names on every icon-only button', () => {
    const f = setup();
    const p = mountPages(f.host, f.editor);
    for (const b of p.el.querySelectorAll('button')) expect(b.getAttribute('aria-label')).toBeTruthy();
    p.destroy();
  });

  it('destroy removes listeners; later store changes leave the DOM alone', () => {
    const f = setup();
    const base = f.listeners();
    const p = mountPages(f.host, f.editor);
    expect(f.listeners()).toBe(base + 1);
    const tabs = p.el.querySelector('.pg-tabs') as HTMLElement;
    p.destroy();
    expect(f.listeners()).toBe(base);
    const html = tabs.outerHTML;
    f.store.addPage('After');
    renamePageOp(f.store, f.store.doc.pages[0]?.id as string, 'Changed');
    expect(tabs.outerHTML).toBe(html);
    expect(f.host.querySelector('.pages')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Layers: tree
// ---------------------------------------------------------------------------

describe('buildLayerRows', () => {
  it('lists root shapes front first', () => {
    const f = setup();
    const a = addGeo(f.store);
    const b = addGeo(f.store);
    const c = addGeo(f.store);
    const rows = buildLayerRows(f.store.page.shapes);
    expect(rows.map((r) => r.id)).toEqual([c.id, b.id, a.id]);
    expect(rows.every((r) => r.depth === 0)).toBe(true);
  });

  it('nests children under frames and groups, front first at every level', () => {
    const f = setup();
    const bottom = addGeo(f.store);
    const frame = addGeo(f.store, { type: 'frame', name: 'Hero' } as Partial<Shape>);
    const k1 = addGeo(f.store, { parent: frame.id });
    const k2 = addGeo(f.store, { parent: frame.id });
    const group = addGeo(f.store, { type: 'group', parent: frame.id } as Partial<Shape>);
    const deep = addGeo(f.store, { parent: group.id });
    const top = addGeo(f.store);
    const rows = buildLayerRows(f.store.page.shapes);
    expect(rows.map((r) => [r.id, r.depth])).toEqual([
      [top.id, 0],
      [frame.id, 0],
      [group.id, 1],
      [deep.id, 2],
      [k2.id, 1],
      [k1.id, 1],
      [bottom.id, 0],
    ]);
    const fr = rows.find((r) => r.id === frame.id);
    expect(fr?.hasChildren).toBe(true);
    expect(fr?.expanded).toBe(true);
    expect(fr?.name).toBe('Hero');
    expect(rows.find((r) => r.id === deep.id)?.parent).toBe(group.id);
  });

  it('collapsed parents hide descendants', () => {
    const f = setup();
    const frame = addGeo(f.store, { type: 'frame' } as Partial<Shape>);
    addGeo(f.store, { parent: frame.id });
    const rows = buildLayerRows(f.store.page.shapes, new Set([frame.id]));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.expanded).toBe(false);
    expect(rows[0]?.hasChildren).toBe(true);
  });

  it('z-order follows fractional index, not insertion order', () => {
    const f = setup();
    const a = addGeo(f.store);
    const b = addGeo(f.store);
    f.store.transact('r', (tx) => tx.reorder(a.id, 'front'));
    expect(buildLayerRows(f.store.page.shapes).map((r) => r.id)).toEqual([a.id, b.id]);
  });

  it('survives orphans and parent cycles, and inherits hidden and locked', () => {
    const f = setup();
    const orphan = addGeo(f.store, { parent: 'gone' });
    const frame = addGeo(f.store, { type: 'frame', hidden: true, locked: true } as Partial<Shape>);
    const child = addGeo(f.store, { parent: frame.id });
    const x = { ...addGeo(f.store), id: 'cyc1', parent: 'cyc2' } as Shape;
    const y = { ...addGeo(f.store), id: 'cyc2', parent: 'cyc1' } as Shape;
    const rows = buildLayerRows([...Object.values(f.store.page.shapes), x, y].filter((s) => s.id !== orphan.id || true));
    expect(rows.some((r) => r.id === orphan.id && r.depth === 0)).toBe(true);
    const c = rows.find((r) => r.id === child.id);
    expect(c?.hiddenByParent).toBe(true);
    expect(c?.lockedByParent).toBe(true);
    expect(c?.hidden).toBe(false);
    expect(rows.some((r) => r.id === 'cyc1')).toBe(false);
  });

  it('labels from names and text, one line', () => {
    const f = setup();
    const g = addGeo(f.store, { label: { text: 'Hello\n  world', font: 'sans', fontSize: 1, bold: false, italic: false, align: 'left', valign: 'top', color: 't:ink' } } as Partial<Shape>);
    expect(layerLabel(g)).toBe('Hello world');
    expect(layerLabel(addGeo(f.store))).toBeNull();
    const long = addGeo(f.store, { type: 'frame', name: 'x'.repeat(200) } as Partial<Shape>);
    expect(layerLabel(long)?.length).toBe(60);
  });

  it('builds 20,000 rows quickly', () => {
    const f = setup();
    addMany(f.store, 20000);
    const t = performance.now();
    const rows = buildLayerRows(f.store.page.shapes);
    const ms = performance.now() - t;
    expect(rows).toHaveLength(20000);
    console.info(`buildLayerRows(20000): ${ms.toFixed(1)}ms`);
    expect(ms).toBeLessThan(1500);
  });
});

describe('isLayerRelevant', () => {
  it('ignores moves and restyles, accepts structural change', () => {
    const f = setup();
    const a = addGeo(f.store);
    const seen: boolean[] = [];
    f.store.subscribe((tx) => seen.push(isLayerRelevant(tx)));
    f.store.transact('move', (tx) => tx.update(a.id, { x: 50 }));
    f.store.transact('lock', (tx) => tx.update(a.id, { locked: true }));
    f.store.transact('add', (tx) => tx.add({ type: 'geo' }));
    f.store.setCamera({ cx: 3, cy: 3, mantissa: 1, decade: 0 });
    f.store.addPage();
    expect(seen).toEqual([false, true, true, false, true]);
    expect(isLayerRelevant({ patches: [] })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Layers: virtualiser
// ---------------------------------------------------------------------------

describe('computeWindow', () => {
  it('picks visible rows plus overscan', () => {
    // 28px rows, 280px viewport = 10 visible rows, scrolled to row 50 exactly.
    const w = computeWindow(50 * 28, 280, 28, 1000, 4);
    expect(w.start).toBe(46);
    expect(w.end).toBe(64);
    expect(w.total).toBe(28000);
  });

  it('handles partial rows at both edges', () => {
    const w = computeWindow(50 * 28 + 10, 280, 28, 1000, 0);
    expect(w.start).toBe(50);
    expect(w.end).toBe(61); // ceil((1410 + 280) / 28) = 61
  });

  it('clamps at the top and the bottom', () => {
    expect(computeWindow(0, 280, 28, 1000, 6).start).toBe(0);
    const bottom = computeWindow(1e9, 280, 28, 1000, 6);
    expect(bottom.end).toBe(1000);
    expect(bottom.start).toBe(1000 - 10 - 6);
    expect(computeWindow(-50, 280, 28, 1000, 6).start).toBe(0);
  });

  it('handles short and empty lists', () => {
    expect(computeWindow(0, 280, 28, 3, 6)).toEqual({ start: 0, end: 3, total: 84 });
    expect(computeWindow(0, 280, 28, 0, 6)).toEqual({ start: 0, end: 0, total: 0 });
  });

  it('never needs more rows than the pool holds', () => {
    for (const top of [0, 13, 28, 777, 5000, 27720]) {
      const w = computeWindow(top, 300, 28, 1000, 6);
      expect(w.end - w.start).toBeLessThanOrEqual(poolSizeFor(300, 28, 6));
    }
  });
});

describe('mountLayers', () => {
  it('keeps the DOM to a small pool on a 20,000-shape board', () => {
    const f = setup();
    addMany(f.store, 20000);
    const l = mountLayers(f.host, f.editor);
    expect(l.rowCount).toBe(20000);
    expect(l.domRowCount).toBeLessThan(40);
    expect(f.host.querySelectorAll('.ly-row').length).toBeLessThan(40);
    const spacer = f.host.querySelector('.ly-spacer') as HTMLElement;
    expect(spacer.style.height).toBe(20000 * LAYER_ROW_HEIGHT + 'px');
    l.destroy();
  });

  it('recycles rows on scroll', async () => {
    const f = setup();
    addMany(f.store, 2000);
    const l = mountLayers(f.host, f.editor);
    const list = f.host.querySelector('.ly-list') as HTMLElement;
    const before = f.host.querySelectorAll('.ly-row').length;
    list.scrollTop = 1000 * LAYER_ROW_HEIGHT;
    list.dispatchEvent(new Event('scroll'));
    await wait(60);
    const rendered = Array.from(f.host.querySelectorAll<HTMLElement>('.ly-row')).filter((e) => !e.hidden);
    expect(f.host.querySelectorAll('.ly-row').length).toBe(before);
    const ys = rendered.map((e) => Number(/translateY\((\d+)px\)/.exec(e.style.transform)?.[1]));
    expect(Math.min(...ys)).toBeGreaterThanOrEqual((1000 - 6) * LAYER_ROW_HEIGHT);
    expect(Math.max(...ys)).toBeLessThan((1000 + 12 + 6 + 2) * LAYER_ROW_HEIGHT);
    l.destroy();
  });

  it('follows the selection both ways', () => {
    const f = setup();
    const a = addGeo(f.store);
    const b = addGeo(f.store);
    const l = mountLayers(f.host, f.editor);
    f.editor.selection.set([a.id]);
    const sel = (): string[] =>
      Array.from(f.host.querySelectorAll<HTMLElement>('.ly-row.is-selected')).map((e) => e.dataset.id as string);
    expect(sel()).toEqual([a.id]);
    // canvas -> panel
    f.editor.selection.set([b.id]);
    expect(sel()).toEqual([b.id]);
    // panel -> canvas
    const rowA = f.host.querySelector(`.ly-row[data-id="${a.id}"]`) as HTMLElement;
    rowA.dispatchEvent(ptr('pointerdown', { x: 5, y: 5 }));
    rowA.dispatchEvent(ptr('pointerup', { x: 5, y: 5 }));
    expect(f.editor.selection.ids).toEqual([a.id]);
    expect(sel()).toEqual([a.id]);
    l.destroy();
  });

  it('lock and hide toggles write through the store', () => {
    const f = setup();
    const a = addGeo(f.store);
    const l = mountLayers(f.host, f.editor);
    (f.host.querySelector('.ly-lock') as HTMLButtonElement).click();
    expect(f.store.expect(a.id).locked).toBe(true);
    (f.host.querySelector('.ly-hide') as HTMLButtonElement).click();
    expect(f.store.expect(a.id).hidden).toBe(true);
    l.flush();
    expect(f.host.querySelector('.ly-lock')?.getAttribute('aria-pressed')).toBe('true');
    expect(f.host.querySelector('.ly-lock')?.getAttribute('aria-label')).toMatch(/^Unlock/);
    l.destroy();
  });

  it('keyboard: arrows move, Enter selects, L locks, Alt+Up reorders', () => {
    const f = setup();
    const a = addGeo(f.store);
    const b = addGeo(f.store);
    const l = mountLayers(f.host, f.editor);
    const list = f.host.querySelector('.ly-list') as HTMLElement;
    const key = (k: string, init: KeyboardEventInit = {}): KeyboardEvent => {
      const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
      list.dispatchEvent(e);
      return e;
    };
    key('ArrowDown'); // first row = b (front)
    key('ArrowDown'); // a
    key('Enter');
    expect(f.editor.selection.ids).toEqual([a.id]);
    key('l');
    expect(f.store.expect(a.id).locked).toBe(true);
    key('ArrowUp'); // b
    key('Enter');
    expect(f.editor.selection.ids).toEqual([b.id]);
    key('ArrowDown');
    key('ArrowDown');
    key('Enter');
    const up = key('ArrowUp', { altKey: true });
    expect(up.defaultPrevented).toBe(true);
    l.flush();
    expect(buildLayerRows(f.store.page.shapes).map((r) => r.id)[0]).toBe(a.id);
    // Unhandled shortcuts keep bubbling to the board.
    expect(key('z', { ctrlKey: true }).defaultPrevented).toBe(false);
    l.destroy();
  });

  it('rebuilds on structural change but not on a plain move', async () => {
    const f = setup();
    const a = addGeo(f.store);
    const l = mountLayers(f.host, f.editor);
    const before = f.host.querySelectorAll('.ly-row:not([hidden])').length;
    f.store.transact('move', (tx) => tx.update(a.id, { x: 9 }));
    f.store.transact('add', (tx) => tx.add({ type: 'geo' }));
    await wait(80);
    expect(l.rowCount).toBe(2);
    expect(f.host.querySelectorAll('.ly-row:not([hidden])').length).toBe(before + 1);
    l.destroy();
  });

  it('has accessible names for the toggles and the tree', () => {
    const f = setup();
    addGeo(f.store);
    const l = mountLayers(f.host, f.editor);
    expect(f.host.querySelector('[role=tree]')?.getAttribute('aria-label')).toBe('Layers');
    for (const b of f.host.querySelectorAll('.ly-row:not([hidden]) .ly-btn')) expect(b.getAttribute('aria-label')).toBeTruthy();
    l.destroy();
  });

  it('destroy removes listeners; later store and selection changes leave the DOM alone', async () => {
    const f = setup();
    const a = addGeo(f.store);
    const base = f.listeners();
    const l = mountLayers(f.host, f.editor);
    expect(f.listeners()).toBe(base + 2);
    const el = l.el;
    const list = el.querySelector('.ly-list') as HTMLElement;
    l.destroy();
    expect(f.listeners()).toBe(base);
    const html = el.outerHTML;
    f.store.transact('add', (tx) => tx.add({ type: 'geo' }));
    f.editor.selection.set([a.id]);
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true }));
    await wait(100);
    expect(el.outerHTML).toBe(html);
    expect(f.store.expect(a.id).locked).toBe(false);
    expect(f.host.querySelector('.layers')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Layers: drag planning
// ---------------------------------------------------------------------------

describe('planDrop', () => {
  function board() {
    const f = setup();
    const a = addGeo(f.store);
    const b = addGeo(f.store);
    const c = addGeo(f.store);
    const d = addGeo(f.store);
    const frame = addGeo(f.store, { type: 'frame' } as Partial<Shape>);
    return { ...f, a, b, c, d, frame };
  }
  const order = (s: Store, parent: ShapeId | null = null): ShapeId[] => s.childrenOf(parent).map((x) => x.id);

  it('maps a one-step move to forward/backward and the ends to front/back', () => {
    const t = board();
    // ascending: a b c d frame
    expect(planDrop(t.store, t.b.id, t.c.id, 'above')?.op).toBe('forward');
    expect(planDrop(t.store, t.c.id, t.b.id, 'below')?.op).toBe('backward');
    expect(planDrop(t.store, t.a.id, t.frame.id, 'above')?.op).toBe('front');
    expect(planDrop(t.store, t.d.id, t.a.id, 'below')?.op).toBe('back');
    expect(planDrop(t.store, t.a.id, t.d.id, 'above')?.op).toBe('index');
  });

  it('is null for no-ops and illegal drops', () => {
    const t = board();
    expect(planDrop(t.store, t.b.id, t.b.id, 'above')).toBeNull();
    expect(planDrop(t.store, t.b.id, t.c.id, 'below')).toBeNull(); // already just below c
    expect(planDrop(t.store, t.b.id, t.a.id, 'above')).toBeNull(); // already just above a
    expect(planDrop(t.store, t.b.id, t.c.id, 'inside')).toBeNull(); // c is not a container
    const kid = addGeo(t.store, { parent: t.frame.id });
    expect(planDrop(t.store, t.frame.id, kid.id, 'above')).toBeNull(); // into own descendant
    expect(planDrop(t.store, t.frame.id, kid.id, 'inside')).toBeNull();
  });

  it('applyDrop reorders through the Mutator', () => {
    const t = board();
    const reorder = vi.spyOn(t.store, 'transact');
    applyDrop(t.store, planDrop(t.store, t.a.id, t.d.id, 'above') as never);
    expect(reorder).toHaveBeenCalledTimes(1);
    expect(order(t.store)).toEqual([t.b.id, t.c.id, t.d.id, t.a.id, t.frame.id]);
    applyDrop(t.store, planDrop(t.store, t.a.id, t.frame.id, 'above') as never);
    expect(order(t.store).at(-1)).toBe(t.a.id);
    expect(order(t.store).at(-2)).toBe(t.frame.id);
    t.history.undo();
    expect(order(t.store)).toEqual([t.b.id, t.c.id, t.d.id, t.a.id, t.frame.id]);
  });

  it('dropping inside a frame reparents on top; dropping beside a child reparents there', () => {
    const t = board();
    const kid = addGeo(t.store, { parent: t.frame.id });
    const into = planDrop(t.store, t.a.id, t.frame.id, 'inside');
    expect(into?.reparent).toBe(true);
    applyDrop(t.store, into as never);
    expect(t.store.expect(t.a.id).parent).toBe(t.frame.id);
    expect(order(t.store, t.frame.id)).toEqual([kid.id, t.a.id]);
    // pull b in below the existing kid
    applyDrop(t.store, planDrop(t.store, t.b.id, kid.id, 'below') as never);
    expect(order(t.store, t.frame.id)).toEqual([t.b.id, kid.id, t.a.id]);
    // and back out to the root, between c and d
    applyDrop(t.store, planDrop(t.store, t.a.id, t.d.id, 'below') as never);
    expect(t.store.expect(t.a.id).parent).toBeNull();
    expect(order(t.store)).toEqual([t.c.id, t.a.id, t.d.id, t.frame.id]);
  });

  it('drop zones', () => {
    expect(dropZoneAt(2, 28, true)).toBe('above');
    expect(dropZoneAt(14, 28, true)).toBe('inside');
    expect(dropZoneAt(26, 28, true)).toBe('below');
    expect(dropZoneAt(14, 28, false)).toBe('below');
    expect(dropZoneAt(13, 28, false)).toBe('above');
  });
});
