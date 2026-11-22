// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createStore, createEmptyDoc, getStoreInternals } from '@/core/store';
import type { Store } from '@/core/store';
import type { Camera, Shape, ShapeId, Transaction } from '@/core/types';
import type { Editor } from '@/editor';
import { cameraForBounds, shapeBounds } from '@/core/navigation';
import {
  clampSlide,
  mountPresentation,
  presentationKeyAction,
  slideOrder,
  type PresentationHandle,
  type PresentationOptions,
} from './presentation';

const VW = 1000;
const VH = 800;

/** A frame at an explicit fractional index, so z-order is under test control. */
function addFrame(store: Store, name: string, index: string, x = 0, y = 0): ShapeId {
  return store.transact('add frame', (tx) => {
    const s = tx.add({
      type: 'frame',
      index,
      x,
      y,
      w: 400,
      h: 300,
      name,
      parent: null,
      background: null,
      fill: 't:surface',
      tidy: 'none',
      liveTidy: false,
      innerCamera: null,
    } as never);
    return s.id;
  });
}

function addGeo(store: Store, index: string): ShapeId {
  return store.transact('add geo', (tx) => tx.add({ type: 'geo', index, x: 0, y: 0, w: 50, h: 50 } as never).id);
}

/**
 * The slice of Editor the presentation reads. The store is real, so the
 * document invariants are real; the camera is written through the store
 * exactly as the editor writes it.
 */
function fakeEditor(store: Store) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const size = { vw: VW, vh: VH };
  const toast = vi.fn<(message: string) => void>();
  const editor = {
    store,
    host,
    get vw() {
      return size.vw;
    },
    get vh() {
      return size.vh;
    },
    get camera() {
      return store.page.camera;
    },
    setCamera(cam: Camera) {
      store.setCamera(cam);
    },
    toast,
  } as unknown as Editor;
  return { editor, host, toast, size };
}

const mounted: PresentationHandle[] = [];

function mount(store: Store, opts: PresentationOptions = {}) {
  const env = fakeEditor(store);
  const handle = mountPresentation(env.editor, env.host, { reducedMotion: true, ...opts });
  mounted.push(handle);
  return { ...env, handle };
}

afterEach(() => {
  for (const h of mounted.splice(0)) h.destroy();
  document.body.innerHTML = '';
});

function key(k: string, init: KeyboardEventInit = {}): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
}

describe('slideOrder', () => {
  it('orders frames by z-order and ignores non-frames', () => {
    const store = createStore(createEmptyDoc());
    const c = addFrame(store, 'C', 'a2');
    addGeo(store, 'a1');
    const a = addFrame(store, 'A', 'a0');
    const b = addFrame(store, 'B', 'a1');

    expect(slideOrder(store.page.shapes)).toEqual([a, b, c]);
  });

  it('places a nested frame after its parent and before the parent later siblings', () => {
    const store = createStore(createEmptyDoc());
    const first = addFrame(store, 'first', 'a0');
    const second = addFrame(store, 'second', 'a1');
    const child = store.transact(
      'child',
      (tx) => tx.add({ type: 'frame', index: 'z', parent: first, x: 0, y: 0, w: 10, h: 10, name: 'child' } as never).id
    );
    expect(slideOrder(store.page.shapes)).toEqual([first, child, second]);
  });

  it('skips hidden frames and frames inside a hidden ancestor', () => {
    const store = createStore(createEmptyDoc());
    const shown = addFrame(store, 'shown', 'a0');
    const hidden = addFrame(store, 'hidden', 'a1');
    store.transact('hide', (tx) => tx.update(hidden, { hidden: true } as Partial<Shape>));
    expect(slideOrder(store.page.shapes)).toEqual([shown]);
  });

  it('honours a partial override first and keeps z-order for the rest', () => {
    const store = createStore(createEmptyDoc());
    const a = addFrame(store, 'A', 'a0');
    const b = addFrame(store, 'B', 'a1');
    const c = addFrame(store, 'C', 'a2');
    expect(slideOrder(store.page.shapes, [c, 'ghost', a])).toEqual([c, a, b]);
  });

  it('returns nothing for a board with no frames', () => {
    const store = createStore(createEmptyDoc());
    addGeo(store, 'a0');
    expect(slideOrder(store.page.shapes)).toEqual([]);
  });
});

describe('pure helpers', () => {
  it('clamps slide indices into range and reports -1 when empty', () => {
    expect(clampSlide(-3, 4)).toBe(0);
    expect(clampSlide(9, 4)).toBe(3);
    expect(clampSlide(2, 4)).toBe(2);
    expect(clampSlide(Number.NaN, 4)).toBe(0);
    expect(clampSlide(0, 0)).toBe(-1);
  });

  it('maps keys to actions, with Shift+Space going back', () => {
    expect(presentationKeyAction('ArrowRight')).toBe('next');
    expect(presentationKeyAction('PageDown')).toBe('next');
    expect(presentationKeyAction(' ')).toBe('next');
    expect(presentationKeyAction(' ', true)).toBe('prev');
    expect(presentationKeyAction('ArrowLeft')).toBe('prev');
    expect(presentationKeyAction('PageUp')).toBe('prev');
    expect(presentationKeyAction('Home')).toBe('first');
    expect(presentationKeyAction('End')).toBe('last');
    expect(presentationKeyAction('Escape')).toBe('exit');
    expect(presentationKeyAction('v')).toBeNull();
  });
});

describe('navigation', () => {
  it('moves with the keys and clamps at both ends', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0');
    addFrame(store, 'B', 'a1');
    addFrame(store, 'C', 'a2');
    const { handle } = mount(store);

    expect(handle.start()).toBe(true);
    expect(handle.state).toMatchObject({ active: true, index: 0, count: 3 });

    key('ArrowLeft');
    expect(handle.state.index).toBe(0);
    key('ArrowRight');
    key(' ');
    expect(handle.state.index).toBe(2);
    key('ArrowRight');
    expect(handle.state.index).toBe(2);

    key('Home');
    expect(handle.state.index).toBe(0);
    key('End');
    expect(handle.state.index).toBe(2);
    key('PageUp');
    expect(handle.state.index).toBe(1);
    key(' ', { shiftKey: true });
    expect(handle.state.index).toBe(0);
  });

  it('flies the camera to fit the current frame', () => {
    const store = createStore(createEmptyDoc());
    const a = addFrame(store, 'A', 'a0', 0, 0);
    const b = addFrame(store, 'B', 'a1', 5000, 5000);
    const { handle } = mount(store);
    handle.start();
    expect(store.page.camera).toEqual(cameraForBounds(shapeBounds(store.expect(a)), VW, VH));
    handle.next();
    expect(store.page.camera).toEqual(cameraForBounds(shapeBounds(store.expect(b)), VW, VH));
  });

  it('exits on Escape and restores the view held on entry', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0', 0, 0);
    addFrame(store, 'B', 'a1', 5000, 5000);
    const before = { ...store.page.camera };
    const { handle } = mount(store);

    handle.start();
    expect(store.page.camera).not.toEqual(before);
    key('Escape');
    expect(handle.state.active).toBe(false);
    expect(store.page.camera).toEqual(before);
  });

  it('ignores keys while inactive so the tools keep them', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0');
    const { handle } = mount(store);
    const ev = new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(handle.state.active).toBe(false);
  });
});

describe('edge cases', () => {
  it('refuses to present a board with no frames, and says so', () => {
    const store = createStore(createEmptyDoc());
    addGeo(store, 'a0');
    const { handle, toast } = mount(store);
    expect(handle.start()).toBe(false);
    expect(handle.state.active).toBe(false);
    expect(toast).toHaveBeenCalledOnce();
  });

  it('treats a single frame as a valid one-slide presentation', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'Only', 'a0');
    const { handle } = mount(store);
    expect(handle.start()).toBe(true);
    expect(handle.state).toMatchObject({ index: 0, count: 1 });
    handle.next();
    handle.prev();
    expect(handle.state.index).toBe(0);
  });

  it('skips the current frame when it is deleted mid-presentation', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0');
    const b = addFrame(store, 'B', 'a1');
    const c = addFrame(store, 'C', 'a2');
    const { handle } = mount(store);
    handle.start();
    handle.next();
    expect(handle.state.frame).toBe(b);

    store.transact('delete', (tx) => tx.remove(b));
    expect(handle.state.active).toBe(true);
    expect(handle.state.frame).toBe(c);
    expect(handle.state.index).toBe(1);
    expect(handle.state.count).toBe(2);
  });

  it('keeps the same frame when an earlier frame is deleted', () => {
    const store = createStore(createEmptyDoc());
    const a = addFrame(store, 'A', 'a0');
    const b = addFrame(store, 'B', 'a1');
    const { handle } = mount(store);
    handle.start();
    handle.next();
    store.transact('delete', (tx) => tx.remove(a));
    expect(handle.state.frame).toBe(b);
    expect(handle.state.index).toBe(0);
  });

  it('ends cleanly when the last frame is deleted', () => {
    const store = createStore(createEmptyDoc());
    const a = addFrame(store, 'A', 'a0');
    const { handle, toast } = mount(store);
    handle.start();
    store.transact('delete', (tx) => tx.remove(a));
    expect(handle.state.active).toBe(false);
    expect(toast).toHaveBeenCalled();
  });

  it('re-fits the current slide when the viewport resizes', async () => {
    const store = createStore(createEmptyDoc());
    const a = addFrame(store, 'A', 'a0');
    const { handle, size } = mount(store);
    handle.start();
    size.vw = 1600;
    size.vh = 1000;
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => {
      expect(store.page.camera).toEqual(cameraForBounds(shapeBounds(store.expect(a)), 1600, 1000));
    });
  });
});

describe('the document is not changed by presenting', () => {
  it('leaves shapes, pages and version untouched, and only ephemeral camera transactions occur', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0', 0, 0);
    addFrame(store, 'B', 'a1', 3000, 2000);
    const shapesBefore = JSON.parse(JSON.stringify(store.page.shapes));
    const pagesBefore = JSON.parse(JSON.stringify(store.doc.pages.map((p) => ({ ...p, camera: null }))));
    const versionBefore = store.version;
    const cameraBefore = { ...store.page.camera };

    const txs: Transaction[] = [];
    store.subscribe((tx) => txs.push(tx));
    const internals = getStoreInternals(store);

    const { handle } = mount(store);
    handle.start();
    handle.next();
    handle.prev();
    key('Escape');

    expect(store.version).toBe(versionBefore);
    expect(JSON.parse(JSON.stringify(store.page.shapes))).toEqual(shapesBefore);
    expect(JSON.parse(JSON.stringify(store.doc.pages.map((p) => ({ ...p, camera: null }))))).toEqual(pagesBefore);
    expect(store.page.camera).toEqual(cameraBefore);
    expect(txs.length).toBeGreaterThan(0);
    expect(txs.every((tx) => internals.isEphemeral(tx))).toBe(true);
  });
});

describe('chrome and the host contract', () => {
  it('shows the slide counter and fires onChange with the state', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0');
    addFrame(store, 'B', 'a1');
    addFrame(store, 'C', 'a2');
    const seen: string[] = [];
    const { handle, host } = mount(store, { onChange: (s) => seen.push(`${s.active}:${s.index}`) });
    handle.start();
    handle.next();
    expect(host.querySelector('.presentation-counter')?.textContent).toBe('2 / 3');
    expect(seen).toContain('true:1');
    handle.stop();
    expect(seen[seen.length - 1]).toBe('false:-1');
  });

  it('disables the prev and next buttons at the ends', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0');
    addFrame(store, 'B', 'a1');
    const { handle, host } = mount(store);
    handle.start();
    const prev = host.querySelector<HTMLButtonElement>('.presentation-prev');
    const next = host.querySelector<HTMLButtonElement>('.presentation-next');
    expect(prev?.disabled).toBe(true);
    expect(next?.disabled).toBe(false);
    handle.last();
    expect(next?.disabled).toBe(true);
  });

  it('builds the DOM once and removes it on destroy', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0');
    const { handle, host } = mount(store);
    handle.start();
    handle.stop();
    handle.start();
    expect(host.querySelectorAll('.presentation').length).toBe(1);
    handle.destroy();
    expect(host.querySelector('.presentation')).toBeNull();
  });

  it('removes every listener it added on destroy', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0');
    addFrame(store, 'B', 'a1');

    const env = fakeEditor(store);
    type Rec = { target: EventTarget; type: string; fn: unknown; capture: boolean };
    const added: Rec[] = [];
    const removed: Rec[] = [];
    const capture = (o: boolean | AddEventListenerOptions | EventListenerOptions | undefined): boolean =>
      typeof o === 'boolean' ? o : o?.capture === true;

    const addSpy = vi.spyOn(EventTarget.prototype, 'addEventListener');
    const removeSpy = vi.spyOn(EventTarget.prototype, 'removeEventListener');
    const handle = mountPresentation(env.editor, env.host, { reducedMotion: true });
    // Only record listeners on the two targets this module uses.
    for (const call of addSpy.mock.calls) {
      const [type, fn, opts] = call;
      const t = addSpy.mock.contexts[addSpy.mock.calls.indexOf(call)] as EventTarget;
      if (t === window || t === env.host) added.push({ target: t, type: type as string, fn, capture: capture(opts) });
    }
    handle.destroy();
    for (let i = 0; i < removeSpy.mock.calls.length; i += 1) {
      const call = removeSpy.mock.calls[i]!;
      const t = removeSpy.mock.contexts[i] as EventTarget;
      if (t === window || t === env.host) removed.push({ target: t, type: call[0] as string, fn: call[1], capture: capture(call[2]) });
    }
    addSpy.mockRestore();
    removeSpy.mockRestore();

    expect(added.length).toBeGreaterThan(0);
    for (const a of added) {
      const found = removed.some((r) => r.target === a.target && r.type === a.type && r.fn === a.fn && r.capture === a.capture);
      expect(found, `listener ${a.type} was not removed`).toBe(true);
    }
  });

  it('does nothing on keys or store changes after destroy', () => {
    const store = createStore(createEmptyDoc());
    addFrame(store, 'A', 'a0');
    addFrame(store, 'B', 'a1');
    const { handle } = mount(store);
    handle.destroy();
    const ev = new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(() =>
      store.transact('add', (tx) => tx.add({ type: 'frame', index: 'a9', x: 0, y: 0, w: 1, h: 1, name: 'z' } as never))
    ).not.toThrow();
    expect(handle.state.active).toBe(false);
    expect(handle.start()).toBe(false);
  });

  it('exposes the slide list without starting', () => {
    const store = createStore(createEmptyDoc());
    const a = addFrame(store, 'A', 'a0');
    const b = addFrame(store, 'B', 'a1');
    const { handle } = mount(store);
    expect(handle.slides()).toEqual([a, b]);
    expect(handle.state.active).toBe(false);
  });
});
