// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, createEmptyDoc } from '@/core/store';
import { createHistory } from '@/core/history';
import { createCamera } from '@/core/camera';
import type { Editor } from '@/editor';
import type { ToolManager } from '@/tools/ToolManager';
import type { GeoKind, Shape, ShapeId, ToolId } from '@/core/types';
import { mountToolbar, GEO_KINDS, TOOL_GROUPS, toolTitle } from './toolbar';
import { mountTopbar, formatZoom, stepZoom } from './topbar';
import { mountContextMenu, createMenu, placeMenu, parseLinkHref, groupTidyMenu, type MenuEntry } from './context-menu';
import { TIDY_MENU } from '@/layout/live-tidy';

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

function key(el: Element, k: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e;
}

function stubTools(initial: ToolId = 'select') {
  let id: ToolId = initial;
  const subs = new Set<(id: ToolId) => void>();
  const tools = {
    get currentId() {
      return id;
    },
    setTool: vi.fn((next: ToolId) => {
      id = next;
      subs.forEach((f) => f(id));
    }),
    subscribe(fn: (id: ToolId) => void) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    toWorld: (p: { x: number; y: number }) => p,
  };
  return tools as unknown as ToolManager & { setTool: ReturnType<typeof vi.fn> };
}

function stubEditor(opts: { selected?: number; hit?: boolean } = {}) {
  const store = createStore(createEmptyDoc('My board'));
  const history = createHistory(store);
  store.setCamera(createCamera(0, 0, 1));
  const host = document.createElement('div');
  host.tabIndex = 0;
  document.body.appendChild(host);

  const added: Shape[] = [];
  store.transact('seed', (tx) => {
    for (let i = 0; i < 4; i++) {
      added.push(
        tx.add({
          type: 'geo',
          geo: 'rect',
          x: i * 200,
          y: 0,
          w: 100,
          h: 100,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
        } as never)
      );
    }
  });

  history.clear();
  let ids: ShapeId[] = added.slice(0, opts.selected ?? 0).map((s) => s.id);
  const selSubs = new Set<() => void>();
  const selection = {
    get ids() {
      return ids;
    },
    get shapes() {
      return ids.map((i) => store.get(i)).filter(Boolean) as Shape[];
    },
    get bounds() {
      return ids.length ? { x: 0, y: 0, w: 100, h: 100 } : null;
    },
    get isEmpty() {
      return ids.length === 0;
    },
    set: (next: readonly ShapeId[]) => {
      ids = [...next];
      selSubs.forEach((f) => f());
    },
    clear: () => selection.set([]),
    selectAll: vi.fn(),
    has: (id: ShapeId) => ids.includes(id),
    subscribe: (f: () => void) => (selSubs.add(f), () => selSubs.delete(f)),
  };

  const editor = {
    store,
    history,
    host,
    selection,
    renderer: { invalidate: vi.fn(), view: { originX: 0, originY: 0, scale: 1, dpr: 1 } },
    theme: { effective: 'light' as 'light' | 'dark', setMode: vi.fn(), subscribe: () => () => undefined, resolve: () => '#000' },
    get camera() {
      return store.page.camera;
    },
    vw: 1000,
    vh: 800,
    nav: [{ frame: null, name: 'Board', camera: createCamera(0, 0, 1) }] as { frame: ShapeId | null; name: string; camera: unknown }[],
    cameraHistory: { backLabel: () => null, forwardLabel: () => null, subscribe: () => () => undefined },
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: vi.fn(),
    goForward: vi.fn(),
    goToLevel: vi.fn(),
    findNearestWork: vi.fn(() => true),
    undo: vi.fn(),
    redo: vi.fn(),
    zoomTo: vi.fn(),
    zoomToFit: vi.fn(),
    zoomToSelection: vi.fn(),
    resetZoom: vi.fn(),
    setLink: vi.fn(),
    hitTest: vi.fn(() => (opts.hit ? added[0]! : null)),
    toast: vi.fn(),
    tools: { toWorld: (p: { x: number; y: number }) => p },
  };
  return { editor: editor as unknown as Editor & typeof editor, added, store };
}

beforeEach(() => {
  document.body.innerHTML = '';
});
afterEach(() => {
  document.body.innerHTML = '';
});

// ---------------------------------------------------------------------------
// Accessible-name sweep
// ---------------------------------------------------------------------------

function accessibleName(el: Element): string {
  return (el.getAttribute('aria-label') ?? '').trim() || (el.textContent ?? '').trim();
}

function expectAllNamed(root: ParentNode): void {
  const controls = root.querySelectorAll('button, input, [role="menuitem"], [role="menuitemradio"], nav, [role="toolbar"], [role="menu"]');
  expect(controls.length).toBeGreaterThan(0);
  for (const c of controls) {
    expect(accessibleName(c), `unnamed ${c.outerHTML.slice(0, 80)}`).not.toBe('');
  }
}

// ---------------------------------------------------------------------------
// Pure placement
// ---------------------------------------------------------------------------

describe('placeMenu', () => {
  const viewport = { w: 1000, h: 800 };
  const size = { w: 200, h: 300 };
  const pt = (x: number, y: number) => ({ x, y, w: 0, h: 0 });

  it('opens down-right of the pointer when there is room', () => {
    const p = placeMenu({ anchor: pt(100, 100), size, viewport });
    expect(p).toMatchObject({ x: 100, y: 100, flippedX: false, flippedY: false, maxHeight: null });
  });

  it('flips left when it would overflow the right edge', () => {
    const p = placeMenu({ anchor: pt(950, 100), size, viewport });
    expect(p.flippedX).toBe(true);
    expect(p.x).toBe(750);
    expect(p.x + size.w).toBeLessThanOrEqual(viewport.w - 8);
  });

  it('flips up when it would overflow the bottom edge', () => {
    const p = placeMenu({ anchor: pt(100, 700), size, viewport });
    expect(p.flippedY).toBe(true);
    expect(p.y).toBe(400);
  });

  it('flips on both axes in the bottom-right corner and stays on screen', () => {
    const p = placeMenu({ anchor: pt(999, 799), size, viewport });
    expect(p.flippedX && p.flippedY).toBe(true);
    expect(p.x).toBeGreaterThanOrEqual(8);
    expect(p.y).toBeGreaterThanOrEqual(8);
    expect(p.x + size.w).toBeLessThanOrEqual(viewport.w - 8);
    expect(p.y + size.h).toBeLessThanOrEqual(viewport.h - 8);
  });

  it('caps the height and scrolls when neither side fits', () => {
    const p = placeMenu({ anchor: pt(100, 300), size: { w: 200, h: 900 }, viewport });
    expect(p.maxHeight).not.toBeNull();
    expect(p.y).toBeGreaterThanOrEqual(8);
    expect(p.y + (p.maxHeight as number)).toBeLessThanOrEqual(viewport.h - 8);
  });

  it('never goes negative in a window smaller than the menu', () => {
    const p = placeMenu({ anchor: pt(10, 10), size: { w: 400, h: 400 }, viewport: { w: 300, h: 300 } });
    expect(p.x).toBeGreaterThanOrEqual(8);
    expect(p.y).toBeGreaterThanOrEqual(8);
  });

  it('drops a dropdown below its trigger with a gap, aligning left edges', () => {
    const p = placeMenu({ anchor: { x: 200, y: 40, w: 80, h: 0 }, size, viewport, gap: 6 });
    expect(p).toMatchObject({ x: 200, y: 46 });
  });

  it('aligns a dropdown to its trigger right edge when it would overflow', () => {
    const p = placeMenu({ anchor: { x: 900, y: 40, w: 80, h: 0 }, size, viewport });
    expect(p.flippedX).toBe(true);
    expect(p.x).toBe(780);
  });

  it('opens a flyout beside its anchor and flips to the other side', () => {
    const beside = placeMenu({ anchor: { x: 12, y: 100, w: 44, h: 44 }, size, viewport, axis: 'x', gap: 8 });
    expect(beside).toMatchObject({ x: 64, y: 100, flippedX: false });
    const flipped = placeMenu({ anchor: { x: 900, y: 100, w: 90, h: 30 }, size, viewport, axis: 'x', gap: 2 });
    expect(flipped.flippedX).toBe(true);
    expect(flipped.x).toBe(698);
  });

  it('keeps a flyout inside the viewport vertically', () => {
    const p = placeMenu({ anchor: { x: 12, y: 700, w: 44, h: 44 }, size, viewport, axis: 'x' });
    expect(p.y + size.h).toBeLessThanOrEqual(viewport.h - 8);
  });
});

describe('pure helpers', () => {
  it('formats zoom at every magnitude', () => {
    expect(formatZoom(1)).toBe('100%');
    expect(formatZoom(0.125)).toBe('13%');
    expect(formatZoom(0.05)).toBe('5%');
    expect(formatZoom(0.005)).toBe('0.5%');
    expect(formatZoom(0.0004)).toBe('0.04%');
    expect(formatZoom(24)).toBe('2.4k%');
    expect(formatZoom(1e6)).toMatch(/e/);
    expect(formatZoom(1e-7)).toMatch(/e/);
    expect(formatZoom(0)).toBe('—');
  });

  it('steps zoom within limits', () => {
    expect(stepZoom(1, 1)).toBeCloseTo(1.5);
    expect(stepZoom(1, -1)).toBeCloseTo(1 / 1.5);
    expect(stepZoom(1e7, 1)).toBe(1e7);
    expect(stepZoom(1e-7, -1)).toBe(1e-7);
  });

  it('only accepts safe link schemes', () => {
    expect(parseLinkHref('example.com')).toBe('https://example.com/');
    expect(parseLinkHref('mailto:a@b.co')).toBe('mailto:a@b.co');
    expect(parseLinkHref('javascript:alert(1)')).toBeNull();
    expect(parseLinkHref('  ')).toBeNull();
  });

  it('groups the tidy menu without losing items', () => {
    const groups = groupTidyMenu();
    expect(groups.flatMap((g) => g.items)).toHaveLength(TIDY_MENU.length);
    expect(groups.map((g) => g.heading)).toEqual(['Arrange', 'Align', 'Distribute', 'Match size']);
  });
});

// ---------------------------------------------------------------------------
// Menu primitive
// ---------------------------------------------------------------------------

describe('createMenu', () => {
  const run = vi.fn();
  const entries = (): MenuEntry[] => [
    { kind: 'item', id: 'apple', label: 'Apple', run: () => run('apple') },
    { kind: 'item', id: 'banana', label: 'Banana', run: () => run('banana'), state: () => ({ disabled: true, reason: 'Need more bananas' }) },
    { kind: 'separator' },
    { kind: 'item', id: 'blueberry', label: 'Blueberry', run: () => run('blueberry') },
    { kind: 'item', id: 'cherry', label: 'Cherry', run: () => run('cherry') },
  ];
  let trigger: HTMLButtonElement;
  let menu: ReturnType<typeof createMenu>;

  beforeEach(() => {
    run.mockClear();
    trigger = document.createElement('button');
    trigger.textContent = 'Fruit';
    document.body.appendChild(trigger);
    menu = createMenu({ label: 'Fruit', entries: entries() });
    trigger.focus();
  });

  const items = (): HTMLElement[] => menu.itemEls();
  const open = (focus: 'first' | 'menu' = 'first'): void =>
    menu.open({ x: 10, y: 10, w: 0, h: 0 }, { focus, returnFocus: trigger });

  it('has menu semantics and is closed until opened', () => {
    expect(menu.el.getAttribute('role')).toBe('menu');
    expect(menu.el.hasAttribute('data-open')).toBe(false);
    open();
    expect(menu.el.hasAttribute('data-open')).toBe(true);
    expect(items().every((i) => i.getAttribute('role') === 'menuitem')).toBe(true);
    expectAllNamed(menu.el);
  });

  it('moves with arrows, wraps, and supports Home/End', () => {
    open();
    expect(document.activeElement).toBe(items()[0]);
    key(menu.el, 'ArrowDown');
    expect(document.activeElement).toBe(items()[1]); // disabled items stay reachable
    key(menu.el, 'ArrowDown');
    expect(document.activeElement).toBe(items()[2]);
    key(menu.el, 'End');
    expect(document.activeElement).toBe(items()[3]);
    key(menu.el, 'ArrowDown');
    expect(document.activeElement).toBe(items()[0]); // wraps
    key(menu.el, 'ArrowUp');
    expect(document.activeElement).toBe(items()[3]);
    key(menu.el, 'Home');
    expect(document.activeElement).toBe(items()[0]);
  });

  it('ArrowDown from the bare container lands on the first item, ArrowUp on the last', () => {
    open('menu');
    expect(document.activeElement).toBe(menu.el);
    key(menu.el, 'ArrowDown');
    expect(document.activeElement).toBe(items()[0]);
    menu.close(false);
    open('menu');
    key(menu.el, 'ArrowUp');
    expect(document.activeElement).toBe(items()[3]);
  });

  it('type-ahead jumps by prefix and cycles repeated letters', () => {
    vi.useFakeTimers();
    open();
    key(items()[0]!, 'c');
    expect(document.activeElement).toBe(items()[3]); // Cherry
    vi.advanceTimersByTime(900);
    key(items()[3]!, 'b');
    expect(document.activeElement).toBe(items()[1]); // Banana
    vi.advanceTimersByTime(900);
    key(items()[1]!, 'b');
    expect(document.activeElement).toBe(items()[2]); // Blueberry
    vi.advanceTimersByTime(900);
    key(items()[2]!, 'b');
    key(items()[2]!, 'l');
    expect(document.activeElement).toBe(items()[2]);
    vi.useRealTimers();
  });

  it('Enter and Space run the item, close the menu and return focus', () => {
    open();
    key(items()[0]!, 'Enter');
    expect(run).toHaveBeenCalledWith('apple');
    expect(menu.isOpen).toBe(false);
    expect(document.activeElement).toBe(trigger);

    open();
    key(menu.el, 'End');
    key(items()[3]!, ' ');
    expect(run).toHaveBeenCalledWith('cherry');
  });

  it('Escape closes and restores focus to the trigger', () => {
    open();
    key(items()[0]!, 'Escape');
    expect(menu.isOpen).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(run).not.toHaveBeenCalled();
  });

  it('Tab closes the menu rather than escaping into the page', () => {
    open();
    const e = key(items()[0]!, 'Tab');
    expect(e.defaultPrevented).toBe(true);
    expect(menu.isOpen).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it('does not run disabled items, keeps the menu open, and explains why', () => {
    open();
    const banana = items()[1]!;
    expect(banana.getAttribute('aria-disabled')).toBe('true');
    expect(banana.title).toBe('Need more bananas');
    banana.click();
    expect(run).not.toHaveBeenCalled();
    expect(menu.isOpen).toBe(true);
  });

  it('closes on outside pointerdown, scroll and wheel, but not on inside ones', () => {
    open();
    menu.el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(menu.isOpen).toBe(true);
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(menu.isOpen).toBe(false);

    open();
    window.dispatchEvent(new Event('scroll'));
    document.dispatchEvent(new Event('scroll'));
    expect(menu.isOpen).toBe(false);

    open();
    document.body.dispatchEvent(new Event('wheel', { bubbles: true }));
    expect(menu.isOpen).toBe(false);
  });

  it('keeps keystrokes inside the menu from reaching window shortcuts', () => {
    const spy = vi.fn();
    window.addEventListener('keydown', spy);
    open();
    key(items()[0]!, 'v');
    key(items()[0]!, 'ArrowDown');
    window.removeEventListener('keydown', spy);
    expect(spy).not.toHaveBeenCalled();
  });

  it('opens a submenu with ArrowRight and closes it with ArrowLeft', () => {
    const sub = createMenu({
      label: 'Nested',
      entries: [
        { kind: 'item', id: 'more', label: 'More', submenu: [{ kind: 'item', id: 'a', label: 'Alpha', run: () => run('alpha') }, { kind: 'item', id: 'b', label: 'Beta', run: () => run('beta') }] },
      ],
    });
    sub.open({ x: 0, y: 0, w: 0, h: 0 }, { focus: 'first', returnFocus: trigger });
    const more = sub.itemEls()[0]!;
    expect(more.getAttribute('aria-haspopup')).toBe('menu');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    key(more, 'ArrowRight');
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const child = document.querySelector('[data-sl-menu="More"]') as HTMLElement;
    expect(child.hasAttribute('data-open')).toBe(true);
    expect(document.activeElement?.textContent).toContain('Alpha');
    key(child, 'ArrowDown');
    expect(document.activeElement?.textContent).toContain('Beta');
    key(child, 'ArrowLeft');
    expect(child.hasAttribute('data-open')).toBe(false);
    expect(document.activeElement).toBe(more);
    key(more, 'ArrowRight');
    key(document.activeElement as HTMLElement, 'Enter');
    expect(run).toHaveBeenCalledWith('alpha');
    expect(sub.isOpen).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tool rail
// ---------------------------------------------------------------------------

describe('toolbar', () => {
  function mount(initial: ToolId = 'select') {
    const { editor } = stubEditor();
    const tools = stubTools(initial);
    let kind: GeoKind = 'rect';
    const shapeTool = { get kind() { return kind; }, setKind: vi.fn((k: GeoKind) => { kind = k; }) };
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const handle = mountToolbar(parent, editor, tools, shapeTool);
    return { editor, tools, shapeTool, handle, parent };
  }
  const btn = (p: ParentNode, id: string): HTMLButtonElement => p.querySelector(`[data-tool="${id}"]`) as HTMLButtonElement;

  it('renders every requested tool exactly once', () => {
    const { parent } = mount();
    const ids = [...parent.querySelectorAll('[data-tool]')].map((b) => (b as HTMLElement).dataset.tool);
    expect(ids).toEqual(['select', 'hand', 'draw', 'highlighter', 'eraser', 'geo', 'arrow', 'text', 'note', 'frame', 'image', 'laser', 'measure', 'eyedropper']);
    expect(TOOL_GROUPS.flat()).toHaveLength(14);
  });

  it('highlights the active tool and moves the highlight on click', () => {
    const { parent, tools } = mount();
    expect(btn(parent, 'select').classList.contains('is-active')).toBe(true);
    expect(btn(parent, 'select').getAttribute('aria-pressed')).toBe('true');
    btn(parent, 'draw').click();
    expect(tools.setTool).toHaveBeenCalledWith('draw');
    expect(btn(parent, 'draw').classList.contains('is-active')).toBe(true);
    expect(btn(parent, 'draw').getAttribute('aria-pressed')).toBe('true');
    expect(btn(parent, 'select').getAttribute('aria-pressed')).toBe('false');
    expect(parent.querySelectorAll('.is-active')).toHaveLength(1);
  });

  it('follows tool changes made elsewhere (keyboard shortcuts)', () => {
    const { parent, tools } = mount();
    tools.setTool('eraser');
    expect(btn(parent, 'eraser').classList.contains('is-active')).toBe(true);
  });

  it('shows each shortcut in the tooltip', () => {
    const { parent } = mount();
    expect(btn(parent, 'draw').title).toBe('Pen (P) — Right-click for settings');
    expect(btn(parent, 'select').title).toBe('Select (V)');
    expect(btn(parent, 'hand').title).toContain('(H)');
    for (const spec of TOOL_GROUPS.flat()) {
      expect(btn(parent, spec.id).getAttribute('aria-keyshortcuts')).toBe(spec.key);
    }
    expect(toolTitle({ label: 'X', key: 'Q', hint: 'hi' })).toBe('X (Q) — hi');
  });

  it('every control has an accessible name', () => {
    const { parent } = mount();
    expectAllNamed(parent);
  });

  it('uses a single tab stop (roving tabindex) and arrows move focus', () => {
    const { parent } = mount();
    const stops = [...parent.querySelectorAll<HTMLButtonElement>('.sl-rail-btn')].filter((b) => b.tabIndex === 0);
    expect(stops).toEqual([btn(parent, 'select')]);
    btn(parent, 'select').focus();
    key(btn(parent, 'select'), 'ArrowDown');
    expect(document.activeElement).toBe(btn(parent, 'hand'));
    key(btn(parent, 'hand'), 'End');
    expect(document.activeElement).toBe(btn(parent, 'eyedropper'));
    key(btn(parent, 'eyedropper'), 'ArrowDown');
    expect(document.activeElement).toBe(btn(parent, 'select'));
    key(btn(parent, 'select'), 'ArrowUp');
    expect(document.activeElement).toBe(btn(parent, 'eyedropper'));
  });

  it('the shape flyout lists all 12 kinds, opens on a second click and selects a kind', () => {
    const { parent, tools, shapeTool, handle } = mount();
    const geo = btn(parent, 'geo');
    expect(geo.getAttribute('aria-haspopup')).toBe('menu');

    geo.click(); // activates the tool
    expect(tools.currentId).toBe('geo');
    expect(handle.shapeMenu.isOpen).toBe(false);

    geo.click(); // second click: flyout
    expect(handle.shapeMenu.isOpen).toBe(true);
    expect(geo.getAttribute('aria-expanded')).toBe('true');
    const items = handle.shapeMenu.itemEls();
    expect(items).toHaveLength(12);
    expect(items.map((i) => i.querySelector('.sl-menu-label')!.textContent)).toEqual(GEO_KINDS.map((g) => g.label));
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');

    const star = items.find((i) => i.dataset.id === 'geo:star')!;
    star.click();
    expect(shapeTool.setKind).toHaveBeenCalledWith('star');
    expect(handle.shapeMenu.isOpen).toBe(false);
    expect(geo.getAttribute('aria-expanded')).toBe('false');
    expect(geo.getAttribute('aria-label')).toBe('Shapes, Star');
  });

  it('ArrowRight on the shapes button opens the flyout and Escape returns focus', () => {
    const { parent, handle, shapeTool } = mount();
    const geo = btn(parent, 'geo');
    geo.focus();
    key(geo, 'ArrowRight');
    expect(handle.shapeMenu.isOpen).toBe(true);
    key(handle.shapeMenu.el, 'ArrowDown');
    key(document.activeElement as HTMLElement, 'Enter');
    expect(shapeTool.setKind).toHaveBeenCalledWith('roundRect');
    expect(document.activeElement).toBe(geo);
  });

  it('scrolls rather than overflowing: the list is its own scroll container', () => {
    mount();
    // The behaviour lives in CSS; assert the structure it depends on.
    const scroll = document.querySelector('.sl-rail-scroll') as HTMLElement;
    expect(scroll.parentElement?.classList.contains('sl-rail')).toBe(true);
    expect(scroll.getAttribute('role')).toBe('toolbar');
    expect(scroll.getAttribute('aria-orientation')).toBe('vertical');
  });

  it('destroy removes the rail and its flyout', () => {
    const { handle } = mount();
    handle.destroy();
    expect(document.querySelector('.sl-rail')).toBeNull();
    expect(document.querySelector('[data-sl-menu="Shapes"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Top bar
// ---------------------------------------------------------------------------

describe('topbar', () => {
  function mount(selected = 0, opts: Parameters<typeof mountTopbar>[2] = {}) {
    const ctx = stubEditor({ selected });
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const handle = mountTopbar(parent, ctx.editor, opts);
    return { ...ctx, handle, parent };
  }
  const byLabel = (p: ParentNode, re: RegExp): HTMLElement =>
    [...p.querySelectorAll<HTMLElement>('button')].find((b) => re.test(b.getAttribute('aria-label') ?? ''))!;

  it('every control has an accessible name', () => {
    const { parent, handle } = mount();
    expectAllNamed(parent);
    for (const m of [handle.zoomMenu, handle.tidyMenu, handle.boardMenu]) {
      m.refresh();
      expectAllNamed(m.el);
    }
  });

  it('shows the board title and renames it on Enter, cancels on Escape', () => {
    const { parent, store } = mount();
    const title = parent.querySelector('.sl-title') as HTMLButtonElement;
    const input = parent.querySelector('.sl-title-input') as HTMLInputElement;
    expect(title.textContent).toBe('My board');
    title.click();
    expect(input.hidden).toBe(false);
    expect(title.hidden).toBe(true);
    input.value = 'Roadmap';
    key(input, 'Enter');
    expect(store.doc.title).toBe('Roadmap');
    expect(title.textContent).toBe('Roadmap');
    expect(document.activeElement).toBe(title);

    title.click();
    input.value = 'Nope';
    key(input, 'Escape');
    expect(store.doc.title).toBe('Roadmap');
    expect(input.hidden).toBe(true);
  });

  it('delegates rename to the host when it provides onRename', () => {
    const onRename = vi.fn();
    const { parent, store } = mount(0, { onRename });
    (parent.querySelector('.sl-title') as HTMLButtonElement).click();
    const input = parent.querySelector('.sl-title-input') as HTMLInputElement;
    input.value = 'Hosted';
    key(input, 'Enter');
    expect(onRename).toHaveBeenCalledWith('Hosted');
    expect(store.doc.title).toBe('My board');
  });

  it('undo and redo carry their labels and are disabled with a reason when empty', () => {
    const { parent, editor, handle } = mount();
    const undo = byLabel(parent, /^Undo/);
    expect(undo.getAttribute('aria-disabled')).toBe('true');
    expect(undo.title).toBe('Nothing to undo');
    undo.click();
    expect(editor.undo).not.toHaveBeenCalled();

    editor.store.transact('Move shapes', (tx) => tx.update(editor.store.ordered()[0]!.id, { x: 5 }));
    handle.update();
    const undo2 = byLabel(parent, /^Undo/);
    expect(undo2.getAttribute('aria-disabled')).toBeNull();
    expect(undo2.title).toContain('Move shapes');
    expect(undo2.getAttribute('aria-label')).toBe('Undo Move shapes');
    undo2.click();
    expect(editor.undo).toHaveBeenCalledTimes(1);
  });

  it('the zoom button shows a percentage and is a menu with the five zoom commands', () => {
    const { parent, handle, editor } = mount();
    const zoom = byLabel(parent, /^Zoom/);
    expect(zoom.textContent).toBe('100%');
    expect(zoom.getAttribute('aria-haspopup')).toBe('menu');
    zoom.click();
    expect(handle.zoomMenu.isOpen).toBe(true);
    const labels = handle.zoomMenu.itemEls().map((i) => i.querySelector('.sl-menu-label')!.textContent);
    expect(labels).toEqual(['Zoom in', 'Zoom out', 'Zoom to 100%', 'Zoom to fit', 'Zoom to selection', 'Find my work', 'Next cluster']);
    handle.zoomMenu.itemEls()[3]!.click();
    expect(editor.zoomToFit).toHaveBeenCalled();
    expect(handle.zoomMenu.isOpen).toBe(false);
    expect(document.activeElement).toBe(zoom);
  });

  it('zoom to selection is disabled without a selection and says why', () => {
    const { handle, parent } = mount(0);
    byLabel(parent, /^Zoom/).click();
    const item = handle.zoomMenu.itemEls().find((i) => i.dataset.id === 'zoom-selection')!;
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.title).toMatch(/select/i);
  });

  it('zoom in calls zoomTo with a larger scale about the viewport centre', () => {
    const { handle, parent, editor } = mount();
    byLabel(parent, /^Zoom/).click();
    handle.zoomMenu.itemEls()[0]!.click();
    expect(editor.zoomTo).toHaveBeenCalledWith(expect.closeTo(1.5), { x: 500, y: 400 });
  });

  it('the tidy menu is driven by TIDY_MENU and disables items the selection is too small for', () => {
    const { handle, parent } = mount(2);
    parent.querySelector<HTMLElement>('.sl-bar-text')!.click(); // Tidy
    expect(handle.tidyMenu.isOpen).toBe(true);
    const items = handle.tidyMenu.itemEls();
    expect(items).toHaveLength(TIDY_MENU.length);
    const dist = items.find((i) => i.dataset.id === 'tidy:Distribute horizontally')!;
    expect(dist.getAttribute('aria-disabled')).toBe('true');
    expect(dist.title).toBe('Select at least 3 shapes (2 selected)');
    const align = items.find((i) => i.dataset.id === 'tidy:Align left')!;
    expect(align.getAttribute('aria-disabled')).toBeNull();
    expect(align.querySelector('kbd')!.textContent).toBe('Alt+A');
  });

  it('tidy items are all disabled with an empty selection', () => {
    const { handle, parent } = mount(0);
    parent.querySelector<HTMLElement>('.sl-bar-text')!.click();
    expect(handle.tidyMenu.itemEls().every((i) => i.getAttribute('aria-disabled') === 'true')).toBe(true);
  });

  it('ArrowDown on a trigger opens its menu on the first item', () => {
    const { handle, parent } = mount();
    const zoom = byLabel(parent, /^Zoom/);
    zoom.focus();
    key(zoom, 'ArrowDown');
    expect(handle.zoomMenu.isOpen).toBe(true);
    expect(document.activeElement).toBe(handle.zoomMenu.itemEls()[0]);
    key(document.activeElement as HTMLElement, 'Escape');
    expect(document.activeElement).toBe(zoom);
    expect(zoom.getAttribute('aria-expanded')).toBe('false');
  });

  it('the breadcrumb appears only inside a frame and navigates by level', () => {
    const { handle, parent, editor } = mount();
    const crumbs = parent.querySelector('.sl-crumbs') as HTMLElement;
    expect(crumbs.hidden).toBe(true);

    editor.nav.push({ frame: 'f1' as ShapeId, name: 'Sprint plan', camera: createCamera(0, 0, 1) });
    handle.update();
    expect(crumbs.hidden).toBe(false);
    const buttons = crumbs.querySelectorAll('button');
    expect([...buttons].map((b) => b.textContent)).toEqual(['Board', 'Sprint plan']);
    expect(buttons[1]!.getAttribute('aria-current')).toBe('location');
    buttons[0]!.click();
    expect(editor.goToLevel).toHaveBeenCalledWith(0);
  });

  it('the theme button names the theme it will switch to and toggles', () => {
    const { parent, editor } = mount();
    const t = byLabel(parent, /theme/);
    expect(t.getAttribute('aria-label')).toBe('Switch to dark theme');
    t.click();
    expect(editor.theme.setMode).toHaveBeenCalledWith('dark');
  });

  it('the board menu disables "All boards" when the host gives no handler', () => {
    const { handle, parent } = mount();
    byLabel(parent, /Board menu/).click();
    const boards = handle.boardMenu.itemEls().find((i) => i.dataset.id === 'boards')!;
    expect(boards.getAttribute('aria-disabled')).toBe('true');
    expect(boards.title).toBeTruthy();
    handle.boardMenu.close(false);

    const onShowBoards = vi.fn();
    const m = mount(0, { onShowBoards });
    byLabel(m.parent, /Board menu/).click();
    m.handle.boardMenu.itemEls().find((i) => i.dataset.id === 'boards')!.click();
    expect(onShowBoards).toHaveBeenCalled();
  });

  it('exports through host overrides', () => {
    const exportAs = vi.fn();
    const { handle, parent } = mount(0, { actions: { exportAs } });
    byLabel(parent, /Board menu/).click();
    handle.boardMenu.itemEls().find((i) => i.dataset.id === 'export:svg')!.click();
    expect(exportAs).toHaveBeenCalledWith('svg', { kind: 'board' });
  });

  it('does not rebuild its controls when state changes', () => {
    const { parent, handle, editor } = mount();
    const before = [...parent.querySelectorAll('button')];
    editor.store.transact('x', (tx) => tx.update(editor.store.ordered()[0]!.id, { x: 9 }));
    handle.update();
    expect([...parent.querySelectorAll('button')]).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Context menu
// ---------------------------------------------------------------------------

describe('context menu', () => {
  function mount(selected: number, hit = false) {
    const ctx = stubEditor({ selected, hit });
    const handle = mountContextMenu(ctx.editor);
    return { ...ctx, handle };
  }
  const labels = (m: { itemEls(): HTMLElement[] }): string[] =>
    m.itemEls().map((i) => i.querySelector('.sl-menu-label')!.textContent as string);
  const item = (m: { itemEls(): HTMLElement[] }, id: string): HTMLElement => m.itemEls().find((i) => i.dataset.id === id)!;

  function rightClick(host: HTMLElement, x = 100, y = 100): MouseEvent {
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y });
    host.dispatchEvent(e);
    return e;
  }

  it('does nothing until mounted, and unmounts cleanly', () => {
    const { editor, handle } = mount(0);
    expect(document.querySelector('.sl-menu')).toBeNull(); // lazily attached on first open
    handle.destroy();
    const e = rightClick(editor.host);
    expect(e.defaultPrevented).toBe(false);
  });

  it('shows different content for a selection than for empty canvas', () => {
    const { editor, handle } = mount(2);
    expect(labels(handle.selectionMenu)).toEqual(
      expect.arrayContaining(['Cut', 'Copy', 'Paste', 'Duplicate', 'Delete', 'Bring to front', 'Bring forward', 'Send backward', 'Send to back', 'Lock', 'Group', 'Add link…', 'Tidy', 'Export selection'])
    );
    expect(labels(handle.canvasMenu)).toEqual(['Paste', 'Select all', 'Zoom to fit', 'Zoom to 100%', 'Find my work', 'Background']);
    expect(labels(handle.canvasMenu)).not.toContain('Delete');

    rightClick(editor.host); // nothing hit, selection not under cursor?
    // The stubbed selection bounds cover (100,100), so the selection menu opens.
    expect(handle.selectionMenu.isOpen).toBe(true);
    expect(handle.canvasMenu.isOpen).toBe(false);
  });

  it('right-clicking empty canvas clears the selection and shows the canvas menu', () => {
    const { editor, handle } = mount(2);
    rightClick(editor.host, 500, 500);
    expect(editor.selection.isEmpty).toBe(true);
    expect(handle.canvasMenu.isOpen).toBe(true);
    expect(handle.selectionMenu.isOpen).toBe(false);
  });

  it('right-clicking an unselected shape selects it first', () => {
    const { editor, added, handle } = mount(0, true);
    rightClick(editor.host);
    expect(editor.selection.ids).toEqual([added[0]!.id]);
    expect(handle.selectionMenu.isOpen).toBe(true);
  });

  it('prevents the native menu and opens with focus on the first item', () => {
    const { editor, handle } = mount(0, true);
    const e = rightClick(editor.host);
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(handle.selectionMenu.itemEls()[0]);
  });

  it('disables group for a single shape with a reason, enables it for two', () => {
    const one = mount(1);
    one.handle.selectionMenu.refresh();
    const g1 = item(one.handle.selectionMenu, 'group');
    expect(g1.getAttribute('aria-disabled')).toBe('true');
    expect(g1.title).toBe('Select at least 2 shapes to group (1 selected)');
    one.handle.destroy();

    const two = mount(2);
    two.handle.selectionMenu.refresh();
    expect(item(two.handle.selectionMenu, 'group').getAttribute('aria-disabled')).toBeNull();
  });

  it('disables paste until something is copied, then pastes', () => {
    const { editor, handle } = mount(2);
    handle.canvasMenu.refresh();
    const paste = item(handle.canvasMenu, 'paste');
    expect(paste.getAttribute('aria-disabled')).toBe('true');
    expect(paste.title).toBe('Nothing copied yet');

    handle.actions.copy(editor.selection.ids);
    handle.canvasMenu.refresh();
    expect(item(handle.canvasMenu, 'paste').getAttribute('aria-disabled')).toBeNull();
    const before = editor.store.ordered().length;
    handle.actions.paste();
    expect(editor.store.ordered().length).toBe(before + 2);
  });

  it('delete removes the selection and is disabled when everything is locked', () => {
    const { editor, handle, store } = mount(2);
    handle.selectionMenu.refresh();
    const before = store.ordered().length;
    rightClick(editor.host);
    item(handle.selectionMenu, 'delete').click();
    expect(store.ordered().length).toBe(before - 2);

    const locked = mount(1);
    locked.store.transact('lock', (tx) => tx.updateMany(locked.editor.selection.ids, { locked: true }));
    locked.handle.selectionMenu.refresh();
    const del = item(locked.handle.selectionMenu, 'delete');
    expect(del.getAttribute('aria-disabled')).toBe('true');
    expect(del.title).toBe('Unlock the selection first');
    expect(item(locked.handle.selectionMenu, 'lock').textContent).toContain('Unlock');
  });

  it('tidy submenu mirrors TIDY_MENU and disables by selection size', () => {
    const { editor, handle } = mount(2);
    rightClick(editor.host);
    const tidy = item(handle.selectionMenu, 'tidy');
    expect(tidy.getAttribute('aria-haspopup')).toBe('menu');
    key(tidy, 'ArrowRight');
    const sub = document.querySelector('[data-sl-menu="Tidy"]') as HTMLElement;
    expect(sub.hasAttribute('data-open')).toBe(true);
    const rows = sub.querySelectorAll<HTMLElement>('.sl-menu-item');
    expect(rows).toHaveLength(TIDY_MENU.length);
    expect(sub.querySelector<HTMLElement>('[data-id="tidy:Distribute vertically"]')!.getAttribute('aria-disabled')).toBe('true');
  });

  it('background submenu is radio items with the current one checked', () => {
    const { editor, handle } = mount(0);
    rightClick(editor.host, 500, 500);
    const bg = item(handle.canvasMenu, 'background');
    key(bg, 'ArrowRight');
    const sub = document.querySelector('[data-sl-menu="Background"]') as HTMLElement;
    const radios = sub.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
    expect(radios).toHaveLength(5);
    const checked = [...radios].filter((r) => r.getAttribute('aria-checked') === 'true');
    expect(checked).toHaveLength(1);
    expect(checked[0]!.dataset.id).toBe(`bg:${editor.store.page.background.kind}`);
    sub.querySelector<HTMLElement>('[data-id="bg:grid"]')!.click();
    expect(editor.store.page.background.kind).toBe('grid');
  });

  it('closes on Escape and restores focus to the canvas', () => {
    const { editor, handle } = mount(0, true);
    editor.host.blur();
    rightClick(editor.host);
    expect(handle.isOpen).toBe(true);
    key(document.activeElement as HTMLElement, 'Escape');
    expect(handle.isOpen).toBe(false);
    expect(document.activeElement).toBe(editor.host);
  });

  it('closes on outside click and on scroll, restoring canvas focus', () => {
    const { editor, handle } = mount(0, true);
    rightClick(editor.host);
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(handle.isOpen).toBe(false);
    expect(document.activeElement).toBe(editor.host);

    rightClick(editor.host);
    document.dispatchEvent(new Event('scroll'));
    expect(handle.isOpen).toBe(false);
    expect(document.activeElement).toBe(editor.host);
  });

  it('activating an item closes the menu and returns focus to the canvas', () => {
    const { editor, handle } = mount(0);
    rightClick(editor.host, 500, 500);
    item(handle.canvasMenu, 'zoom-fit').click();
    expect(editor.zoomToFit).toHaveBeenCalled();
    expect(handle.isOpen).toBe(false);
    expect(document.activeElement).toBe(editor.host);
  });

  it('positions itself on screen: flips near the right and bottom edges', () => {
    const { editor, handle } = mount(0);
    // jsdom has no layout, so give the menu a size to measure.
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isMenu = this.classList.contains('sl-menu');
      return { x: 0, y: 0, left: 0, top: 0, right: isMenu ? 220 : 0, bottom: isMenu ? 300 : 0, width: isMenu ? 220 : 0, height: isMenu ? 300 : 0, toJSON: () => ({}) } as DOMRect;
    });
    rightClick(editor.host, window.innerWidth - 4, window.innerHeight - 4);
    const el = handle.canvasMenu.el;
    expect(el.dataset.sideX).toBe('left');
    expect(el.dataset.sideY).toBe('up');
    expect(parseInt(el.style.left, 10) + 220).toBeLessThanOrEqual(window.innerWidth - 8);
    expect(parseInt(el.style.top, 10) + 300).toBeLessThanOrEqual(window.innerHeight - 8);
    spy.mockRestore();
  });

  it('every control in both menus has an accessible name', () => {
    const { handle } = mount(2);
    handle.selectionMenu.refresh();
    handle.canvasMenu.refresh();
    expectAllNamed(handle.selectionMenu.el);
    expectAllNamed(handle.canvasMenu.el);
  });

  it('opens from the keyboard with the ContextMenu key', () => {
    const { editor, handle } = mount(2);
    editor.host.focus();
    key(editor.host, 'ContextMenu');
    expect(handle.selectionMenu.isOpen).toBe(true);
    handle.close();
    key(editor.host, 'F10', { shiftKey: true });
    expect(handle.isOpen).toBe(true);
  });

  it('groups and ungroups through the real store', () => {
    const { editor, handle, store } = mount(2);
    handle.actions.group(editor.selection.ids);
    const groups = store.ordered().filter((s) => s.type === 'group');
    expect(groups).toHaveLength(1);
    const g = groups[0]!;
    expect(store.childrenOf(g.id)).toHaveLength(2);
    handle.actions.ungroup([g.id]);
    expect(store.ordered().filter((s) => s.type === 'group')).toHaveLength(0);
    expect(store.ordered()).toHaveLength(4);
  });
});
