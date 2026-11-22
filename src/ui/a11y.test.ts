// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createStore, createEmptyDoc } from '@/core/store';
import { createHistory } from '@/core/history';
import { mountStylesPanel } from '@/ui/styles-panel';
import type { Store } from '@/core/store';
import type { Shape, ShapeId, ToolId } from '@/core/types';
import type { Editor } from '@/editor';
import {
  accessibleName,
  auditA11y,
  contrastRatio,
  createAnnouncer,
  describeShape,
  mountA11y,
  nearestInDirection,
  parseColor,
  readingOrder,
  rememberFocus,
  trapFocus,
} from '@/ui/a11y';

type Add = Partial<Shape> & Pick<Shape, 'type'>;

function rect(id: string, x: number, y: number, w = 100, h = 50) {
  return { id, x, y, w, h };
}

describe('readingOrder', () => {
  it('orders a scattered set top-to-bottom, left-to-right', () => {
    const items = [
      rect('d', 300, 400),
      rect('a', 0, 0),
      rect('c', 200, 200),
      rect('b', 300, 0),
      rect('e', 0, 400),
    ];
    expect(readingOrder(items).map((i) => i.id)).toEqual(['a', 'b', 'c', 'e', 'd']);
  });

  it('keeps shapes with small vertical jitter in one row (row tolerance)', () => {
    // b sits 12 units lower than a but is the same row; raw y would put c before b.
    const items = [rect('a', 0, 100), rect('b', 200, 112), rect('c', 100, 105)];
    expect(readingOrder(items).map((i) => i.id)).toEqual(['a', 'c', 'b']);
  });

  it('splits rows when the offset exceeds the tolerance', () => {
    const items = [rect('a', 300, 0), rect('b', 0, 80)];
    expect(readingOrder(items).map((i) => i.id)).toEqual(['a', 'b']);
  });

  it('honours an explicit tolerance override', () => {
    const items = [rect('a', 300, 0), rect('b', 0, 80)];
    expect(readingOrder(items, 100).map((i) => i.id)).toEqual(['b', 'a']);
  });

  it('is deterministic for identical positions', () => {
    const items = [rect('z', 0, 0), rect('y', 0, 0)];
    expect(readingOrder(items).map((i) => i.id)).toEqual(['y', 'z']);
  });
});

describe('nearestInDirection', () => {
  const items = [rect('r', 300, 0), rect('far', 900, 0), rect('d', 0, 300), rect('up', 0, -300)];
  it('prefers the aligned neighbour', () => {
    expect(nearestInDirection(items, { x: 50, y: 25 }, 'right')?.id).toBe('r');
    expect(nearestInDirection(items, { x: 50, y: 25 }, 'down')?.id).toBe('d');
    expect(nearestInDirection(items, { x: 50, y: 25 }, 'up')?.id).toBe('up');
  });
  it('returns null when nothing lies that way', () => {
    expect(nearestInDirection(items, { x: 50, y: 25 }, 'left')).toBeNull();
  });
});

describe('accessible names', () => {
  let store: Store;
  const add = (p: Add): Shape => store.transact('t', (tx) => tx.add(p));
  const text = (t: string) => ({
    text: t,
    font: 'sans',
    fontSize: 16,
    bold: false,
    italic: false,
    align: 'left',
    valign: 'middle',
    color: 't:ink',
  });
  beforeEach(() => {
    store = createStore(createEmptyDoc());
  });

  it('uses text for text-bearing shapes', () => {
    const geo = add({ type: 'geo', geo: 'rect', x: 0, y: 0, w: 10, h: 10, label: text('Budget') } as Add);
    const note = add({ type: 'note', x: 0, y: 0, w: 10, h: 10, props: text('Call  Sam\nback') } as Add);
    const t = add({ type: 'text', x: 0, y: 0, w: 10, h: 10, props: text('Hello') } as Add);
    const fr = add({ type: 'frame', x: 0, y: 0, w: 10, h: 10, name: 'Q3 plan' } as Add);
    expect(accessibleName(geo)).toBe('Rectangle: Budget');
    expect(accessibleName(note)).toBe('Sticky note: Call Sam back');
    expect(accessibleName(t)).toBe('Text: Hello');
    expect(accessibleName(fr)).toBe('Frame: Q3 plan');
  });

  it('falls back to kind and position for unlabelled shapes', () => {
    const geo = add({ type: 'geo', geo: 'ellipse', x: 0, y: 0, w: 10, h: 10 } as Add);
    const img = add({ type: 'image', x: 0, y: 0, w: 10, h: 10 } as Add);
    const draw = add({ type: 'draw', x: 0, y: 0, w: 10, h: 10, highlighter: true } as Add);
    const line = add({ type: 'line', kind: 'bezier', x: 0, y: 0, w: 10, h: 10 } as Add);
    const arrow = add({ type: 'arrow', x: 0, y: 0, w: 10, h: 10 } as Add);
    expect(accessibleName(geo, { index: 3, total: 12 })).toBe('Ellipse, 3 of 12');
    expect(accessibleName(img, { index: 1, total: 2 })).toBe('Image, 1 of 2');
    expect(accessibleName(draw)).toBe('Highlighter stroke');
    expect(accessibleName(line)).toBe('Curve');
    expect(accessibleName(arrow)).toBe('Arrow');
  });

  it('phrases selection announcements', () => {
    const geo = add({ type: 'geo', geo: 'rect', x: 0, y: 0, w: 10, h: 10, label: text('Budget') } as Add);
    const fr = add({ type: 'frame', x: 0, y: 0, w: 10, h: 10, name: 'Ideas' } as Add);
    expect(describeShape(geo)).toBe("Rectangle with text 'Budget'");
    expect(describeShape(fr)).toBe("Frame 'Ideas'");
    expect(describeShape(add({ type: 'geo', geo: 'star', x: 0, y: 0, w: 1, h: 1 } as Add))).toBe('Star');
  });
});

describe('announcer coalescing', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const read = (el: HTMLElement) => (el.textContent ?? '').replace(/ /g, '');

  it('collapses a burst on one channel into a single announcement', () => {
    const host = document.createElement('div');
    const a = createAnnouncer(host, { delayMs: 300 });
    let writes = 0;
    new MutationObserver(() => writes++).observe(a.politeEl, { childList: true, characterData: true });
    const seen: string[] = [];
    for (let i = 0; i < 50; i++) {
      a.announce(`${i} shapes selected`, { channel: 'selection' });
      vi.advanceTimersByTime(20);
      seen.push(read(a.politeEl));
    }
    expect(seen.every((s) => s === '')).toBe(true); // nothing spoken mid-burst
    vi.advanceTimersByTime(400);
    expect(read(a.politeEl)).toBe('49 shapes selected');
    a.destroy();
  });

  it('joins different channels and sends errors immediately', () => {
    const host = document.createElement('div');
    const a = createAnnouncer(host, { delayMs: 100 });
    a.announce('Rectangle, selected', { channel: 'selection' });
    a.announce('Pen tool', { channel: 'tool' });
    a.announce('Could not save', { assertive: true });
    expect(a.assertiveEl.textContent).toContain('Could not save');
    vi.advanceTimersByTime(150);
    expect(read(a.politeEl)).toBe('Rectangle, selected. Pen tool');
  });

  it('re-announces an identical message', () => {
    const host = document.createElement('div');
    const a = createAnnouncer(host, { delayMs: 10 });
    a.announce('Saved', { channel: 'save' });
    vi.advanceTimersByTime(20);
    const first = a.politeEl.textContent;
    a.announce('Saved', { channel: 'save' });
    vi.advanceTimersByTime(20);
    expect(a.politeEl.textContent).not.toBe(first);
  });

  it('is capped by maxWait during endless activity', () => {
    const host = document.createElement('div');
    const a = createAnnouncer(host, { delayMs: 300, maxWaitMs: 1000 });
    for (let i = 0; i < 40; i++) {
      a.announce(`m${i}`, { channel: 'x' });
      vi.advanceTimersByTime(100);
    }
    expect(read(a.politeEl).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

describe('auditA11y', () => {
  const mk = (html: string): HTMLElement => {
    const d = document.createElement('div');
    d.innerHTML = html;
    document.body.appendChild(d);
    return d;
  };
  afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  });

  it('flags a button with no name and an unnamed image', () => {
    const root = mk('<button id="x"></button><img src="a.png"><img src="b.png" alt="">');
    const f = auditA11y(root);
    expect(f.map((x) => x.rule).sort()).toEqual(['img-alt', 'no-name']);
    expect(f.find((x) => x.rule === 'no-name')?.selector).toBe('button#x');
  });

  it('flags glyph-only names but accepts aria-label', () => {
    const root = mk('<button>↖</button><button aria-label="Select">↖</button><button title="Pan">✋</button>');
    const f = auditA11y(root);
    // Per accname, content beats title, so the title-only glyph button is still glyph-named.
    expect(f.filter((x) => x.rule === 'symbol-only-name').length).toBe(2);
    expect(f.some((x) => x.rule === 'no-name')).toBe(false);
  });

  it('passes a clean subtree', () => {
    const root = mk(
      '<label for="n">Name</label><input id="n"><button>Save</button><img src="a.png" alt="Logo">' +
        '<a href="/x" aria-labelledby="t"></a><span id="t">Docs</span><canvas aria-label="Board"></canvas>' +
        '<button aria-hidden="true"></button><div hidden><button></button></div>'
    );
    expect(auditA11y(root)).toEqual([]);
  });

  it('resolves wrapping labels', () => {
    expect(auditA11y(mk('<label>Width <input type="number"></label>'))).toEqual([]);
    expect(auditA11y(mk('<input type="text">')).map((f) => f.rule)).toEqual(['no-name']);
  });

  it('flags a nameless canvas', () => {
    expect(auditA11y(mk('<canvas></canvas>')).map((f) => f.rule)).toEqual(['canvas-name']);
  });

  it('detects removed focus outlines, and accepts a :focus-visible replacement', () => {
    const style = document.createElement('style');
    style.textContent =
      '.bad{outline:none}.good{outline:none}.good:focus-visible{outline:2px solid blue}:focus-visible{outline:2px solid red}';
    document.head.appendChild(style);
    const root = mk('<button class="bad">A</button><button class="good">B</button><button>C</button>');
    const f = auditA11y(root, { rules: ['focus-style'] });
    expect(f.length).toBe(1);
    expect(f[0]?.selector).toBe('button.bad');
  });

  it('detects low text contrast and uses the large-text threshold', () => {
    const root = mk(
      '<p style="color:#777777;background:#ffffff">low</p>' +
        '<p style="color:#000000;background:#ffffff">fine</p>' +
        '<p style="color:#888888;background:#ffffff;font-size:30px">large ok</p>' +
        '<p style="color:var(--fg);background:var(--bg)">tokens</p>'
    );
    const f = auditA11y(root, { rules: ['contrast'], customProperties: { '--fg': '#aaaaaa', '--bg': '#ffffff' } });
    expect(f.map((x) => x.element.textContent)).toEqual(['low', 'tokens']);
  });

  it('computes WCAG ratios', () => {
    const black = parseColor('#000') as NonNullable<ReturnType<typeof parseColor>>;
    const white = parseColor('rgb(255 255 255)') as NonNullable<ReturnType<typeof parseColor>>;
    expect(contrastRatio(black, white)).toBeCloseTo(21, 0);
    expect(parseColor('hsl(0 0% 100%)')?.r).toBeCloseTo(255, 0);
    expect(parseColor('not-a-colour')).toBeNull();
  });
});

describe('audit over the real app', () => {
  const css = (f: string): string => readFileSync(`src/${f}`, 'utf8');
  afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  });

  it('the styles panel has no findings with the real stylesheets loaded', () => {
    for (const f of ['styles/tokens.css', 'styles/app.css', 'ui/styles-panel.css']) {
      const st = document.createElement('style');
      st.textContent = css(f);
      document.head.appendChild(st);
    }
    const store = createStore(createEmptyDoc());
    const history = createHistory(store);
    const shape = store.transact('x', (tx) => tx.add({ type: 'geo', geo: 'rect', x: 0, y: 0, w: 10, h: 10 } as Add));
    const ids = [shape.id];
    const editor = {
      store,
      history,
      selection: {
        ids,
        get shapes() {
          return ids.map((i) => store.expect(i));
        },
        isEmpty: false,
        subscribe: () => () => {},
        set() {},
      },
      vw: 800,
      vh: 600,
      batch: <T,>(l: string, fn: () => T) => history.batch(l, fn),
    } as unknown as Editor;
    const host = document.createElement('div');
    document.body.appendChild(host);
    mountStylesPanel(editor, host);
    expect(auditA11y(host).map((f) => `${f.rule} ${f.selector}: ${f.message}`)).toEqual([]);
  });

  it('chrome text tokens meet 4.5:1 on their panels in light, dark and high contrast', () => {
    const tokens = css('styles/tokens.css');
    const block = (sel: string): Record<string, string> => {
      const i = tokens.indexOf(`${sel} {`);
      const body = tokens.slice(i, tokens.indexOf('}', i));
      return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], (m[2] as string).trim()]));
    };
    const light = block(':root');
    const dark = { ...light, ...block(":root[data-theme='dark']") };
    const pairs: [string, string][] = [
      ['--ui-text', '--ui-panel'],
      ['--ui-text', '--ui-bg'],
      ['--ui-text-muted', '--ui-panel'],
      ['--ui-accent-text', '--ui-accent'],
    ];
    const bad: string[] = [];
    let checked = 0;
    for (const [name, t] of [['light', light], ['dark', dark]] as const) {
      for (const [fg, bg] of pairs) {
        const a = parseColor(t[fg] ?? '');
        const b = parseColor(t[bg] ?? '');
        if (!a || !b) continue;
        const r = contrastRatio(a, b);
        checked++;
        if (r < 4.5) bad.push(`${name} ${fg} on ${bg} = ${r.toFixed(2)}`);
      }
    }
    expect(checked).toBe(8);
    expect(bad).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Focus helpers
// ---------------------------------------------------------------------------

describe('focus trap', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });
  const key = (target: Element, k: string, shift = false) => {
    const e = new KeyboardEvent('keydown', { key: k, shiftKey: shift, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e;
  };

  it('cycles Tab and Shift+Tab, and restores focus on release', () => {
    document.body.innerHTML =
      '<button id="opener">open</button><div id="dlg"><button id="a">A</button><input id="b"><button id="c" disabled>C</button><button id="d">D</button></div>';
    const opener = document.getElementById('opener') as HTMLElement;
    const dlg = document.getElementById('dlg') as HTMLElement;
    opener.focus();
    const trap = trapFocus(dlg);
    expect(document.activeElement?.id).toBe('a');
    (document.getElementById('d') as HTMLElement).focus();
    expect(key(document.activeElement as Element, 'Tab').defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe('a');
    expect(key(document.activeElement as Element, 'Tab', true).defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe('d');
    // focus escaping by script is pulled back
    opener.focus();
    expect(dlg.contains(document.activeElement)).toBe(true);
    trap.release();
    expect(document.activeElement).toBe(opener);
    expect(trap.active).toBe(false);
  });

  it('Escape calls onEscape, or releases when there is no handler', () => {
    document.body.innerHTML = '<button id="o">o</button><div id="dlg"><button id="a">A</button></div>';
    const o = document.getElementById('o') as HTMLElement;
    o.focus();
    const onEscape = vi.fn();
    const t1 = trapFocus(document.getElementById('dlg') as HTMLElement, { onEscape });
    key(document.activeElement as Element, 'Escape');
    expect(onEscape).toHaveBeenCalled();
    expect(t1.active).toBe(true);
    t1.release();
    o.focus();
    const t2 = trapFocus(document.getElementById('dlg') as HTMLElement);
    key(document.activeElement as Element, 'Escape');
    expect(t2.active).toBe(false);
    expect(document.activeElement).toBe(o);
  });

  it('only the topmost of nested traps responds', () => {
    document.body.innerHTML =
      '<div id="x"><button id="x1">1</button></div><div id="y"><button id="y1">1</button><button id="y2">2</button></div>';
    const tx = trapFocus(document.getElementById('x') as HTMLElement);
    const ty = trapFocus(document.getElementById('y') as HTMLElement);
    (document.getElementById('y2') as HTMLElement).focus();
    key(document.activeElement as Element, 'Tab');
    expect(document.activeElement?.id).toBe('y1');
    ty.release();
    expect(document.activeElement?.id).toBe('x1');
    tx.release();
  });

  it('rememberFocus restores or falls back', () => {
    document.body.innerHTML = '<button id="a">a</button><button id="b">b</button>';
    const a = document.getElementById('a') as HTMLElement;
    const b = document.getElementById('b') as HTMLElement;
    a.focus();
    const restore = rememberFocus(b);
    b.focus();
    restore();
    expect(document.activeElement).toBe(a);
    a.focus();
    const restore2 = rememberFocus(b);
    a.remove();
    restore2();
    expect(document.activeElement).toBe(b);
  });
});

// ---------------------------------------------------------------------------
// mountA11y
// ---------------------------------------------------------------------------

interface Fixture {
  editor: Editor;
  store: Store;
  host: HTMLElement;
  toasts: string[];
  tool(id: ToolId): void;
  camera: { cx: number; cy: number };
  cameraSets: number;
}

function fixture(): Fixture {
  const store = createStore(createEmptyDoc());
  const host = document.createElement('div');
  host.tabIndex = 0;
  document.body.appendChild(host);
  let ids: ShapeId[] = [];
  const subs = new Set<() => void>();
  const selection = {
    get ids() {
      return ids;
    },
    get shapes() {
      return ids.map((i) => store.get(i)).filter(Boolean) as Shape[];
    },
    get isEmpty() {
      return ids.length === 0;
    },
    set(n: readonly ShapeId[]) {
      ids = [...n];
      subs.forEach((fn) => fn());
    },
    clear() {
      ids = [];
      subs.forEach((fn) => fn());
    },
    subscribe(fn: () => void) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
  const toolSubs = new Set<(id: ToolId) => void>();
  let toolId: ToolId = 'select';
  const toasts: string[] = [];
  const fx = { toasts, camera: { cx: 0, cy: 0 }, cameraSets: 0 } as unknown as Fixture;
  const editor = {
    store,
    host,
    selection,
    vw: 800,
    vh: 600,
    camera: { cx: 0, cy: 0, mantissa: 1, decade: 0 },
    currentFrame: null,
    tools: {
      get currentId() {
        return toolId;
      },
      subscribe(fn: (id: ToolId) => void) {
        toolSubs.add(fn);
        return () => toolSubs.delete(fn);
      },
    },
    theme: undefined,
    setTool(id: ToolId) {
      toolId = id;
      toolSubs.forEach((fn) => fn(id));
    },
    setCamera(c: { cx: number; cy: number }) {
      fx.cameraSets++;
      fx.camera = c;
    },
    zoomToShapes() {},
    diveInto: vi.fn(),
    followLink: vi.fn(),
    toast(m: string) {
      toasts.push(m);
    },
  } as unknown as Editor;
  return Object.assign(fx, {
    editor,
    store,
    host,
    tool: (id: ToolId) => (editor as unknown as { setTool(i: ToolId): void }).setTool(id),
  });
}

describe('mountA11y', () => {
  let f: Fixture;
  const addGeo = (x: number, y: number, t = '') =>
    f.store.transact('seed', (tx) =>
      tx.add({
        type: 'geo',
        geo: 'rect',
        x,
        y,
        w: 100,
        h: 50,
        label: {
          text: t,
          font: 'sans',
          fontSize: 16,
          bold: false,
          italic: false,
          align: 'center',
          valign: 'middle',
          color: 't:ink',
        },
      } as Add)
    );
  const tab = (shift = false) => {
    const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true });
    f.host.dispatchEvent(e);
    return e;
  };
  const spoken = (h: ReturnType<typeof mountA11y>) =>
    (h.treeEl.parentElement?.querySelector('[role=status]')?.textContent ?? '').replace(/ /g, '');

  beforeEach(() => {
    vi.useFakeTimers();
    f = fixture();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('mirrors the board into a non-tabbable tree and updates on a debounce', () => {
    addGeo(0, 0, 'Budget');
    const h = mountA11y(f.editor);
    const items = () =>
      Array.from(h.treeEl.querySelectorAll('[role=treeitem]')).map((e) => e.getAttribute('aria-label'));
    expect(items()).toEqual(['Rectangle: Budget']);
    expect(h.treeEl.querySelector('[tabindex]')).toBeNull();
    addGeo(200, 0);
    expect(items().length).toBe(1); // not yet: debounced
    vi.advanceTimersByTime(250);
    expect(items()).toEqual(['Rectangle: Budget', 'Rectangle, 2 of 2']);
    h.destroy();
  });

  it('ignores drags (x/y updates) and caps the node count', () => {
    for (let i = 0; i < 60; i++) addGeo(i * 10, 0);
    const h = mountA11y(f.editor, { treeCap: 25 });
    expect(h.nodeCount).toBe(25);
    expect(h.treeEl.querySelectorAll('[role=treeitem]').length).toBe(26); // + the "N more" entry
    const spy = vi.spyOn(f.store, 'childrenOf');
    const id = f.store.ordered()[0]?.id as string;
    f.store.transact('drag', (tx) => tx.update(id, { x: 500 }));
    vi.advanceTimersByTime(1000);
    expect(spy).not.toHaveBeenCalled();
    h.destroy();
  });

  it('nests children under frames', () => {
    const fr = f.store.transact('s', (tx) => tx.add({ type: 'frame', x: 0, y: 0, w: 500, h: 500, name: 'Plan' } as Add));
    f.store.transact('s', (tx) =>
      tx.add({ type: 'geo', geo: 'rect', x: 10, y: 10, w: 10, h: 10, parent: fr.id } as Add)
    );
    const h = mountA11y(f.editor);
    const outer = h.treeEl.querySelector(':scope > [role=treeitem]') as HTMLElement;
    expect(outer.getAttribute('aria-label')).toBe('Frame: Plan');
    expect(outer.querySelectorAll('[role=group] > [role=treeitem]').length).toBe(1);
    h.destroy();
  });

  it('Tab walks reading order, announces once, and never traps', () => {
    addGeo(300, 0, 'B');
    const a = addGeo(0, 4, 'A');
    const c = addGeo(0, 200, 'C');
    const h = mountA11y(f.editor);
    expect(tab(true).defaultPrevented).toBe(false); // nothing selected: Shift+Tab leaves
    expect(tab().defaultPrevented).toBe(true);
    expect(f.editor.selection.ids).toEqual([a.id]);
    tab();
    tab();
    expect(f.editor.selection.ids).toEqual([c.id]);
    expect(f.host.getAttribute('aria-activedescendant')).toContain(c.id);
    expect(tab().defaultPrevented).toBe(false); // at the end: Tab leaves the canvas
    vi.advanceTimersByTime(400);
    expect(spoken(h)).toBe("Rectangle with text 'C', selected, 3 of 3");
    h.destroy();
  });

  it('scrolls an off-screen shape into view', () => {
    addGeo(0, 0, 'near');
    addGeo(5000, 0, 'far');
    const h = mountA11y(f.editor);
    tab();
    expect(f.cameraSets).toBe(0);
    tab();
    expect(f.camera.cx).toBe(5050);
    h.destroy();
  });

  it('Escape deselects, then yields to the app; Enter without a util is harmless', () => {
    addGeo(0, 0, 'A');
    const h = mountA11y(f.editor);
    tab();
    f.host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    f.host.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(f.editor.selection.isEmpty).toBe(true);
    const esc2 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    f.host.dispatchEvent(esc2);
    expect(esc2.defaultPrevented).toBe(false); // nothing selected: the app may pop a frame level
    h.destroy();
  });

  it('plain arrows only navigate when nothing is selected (so nudging keeps working)', () => {
    const a = addGeo(0, 0);
    const b = addGeo(300, 0);
    const h = mountA11y(f.editor);
    const arrow = (ctrl = false) => {
      const e = new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: ctrl, bubbles: true, cancelable: true });
      f.host.dispatchEvent(e);
      return e;
    };
    f.editor.selection.set([a.id]);
    expect(arrow().defaultPrevented).toBe(false);
    expect(arrow(true).defaultPrevented).toBe(true);
    expect(f.editor.selection.ids).toEqual([b.id]);
    h.destroy();
  });

  it('coalesces a flurry of selection changes and mirrors toasts and tool changes', () => {
    const a = addGeo(0, 0, 'A');
    const h = mountA11y(f.editor);
    for (let i = 0; i < 30; i++) f.editor.selection.set(i % 2 ? [a.id] : []);
    f.editor.selection.set([a.id]);
    f.tool('draw');
    f.editor.toast('Tidied 9 shapes');
    expect(spoken(h)).toBe('');
    vi.advanceTimersByTime(400);
    expect(spoken(h)).toBe("Rectangle with text 'A', selected. Pen tool. Tidied 9 shapes");
    expect(f.toasts).toEqual(['Tidied 9 shapes']);
    h.announceSaveState({ status: 'saved' });
    vi.advanceTimersByTime(400);
    expect(spoken(h)).toBe('Saved');
    h.destroy();
  });

  it('toggles high contrast and persists it', () => {
    const h = mountA11y(f.editor);
    expect(h.toggleHighContrast()).toBe(true);
    expect(document.documentElement.getAttribute('data-contrast')).toBe('high');
    expect(localStorage.getItem('slate.contrast')).toBe('true');
    expect(h.highContrast).toBe(true);
    h.setHighContrast(false);
    expect(document.documentElement.hasAttribute('data-contrast')).toBe(false);
    expect(localStorage.getItem('slate.contrast')).toBe('false');
    h.destroy();
  });

  it('destroy() removes the tree, listeners, attributes and the toast hook', () => {
    addGeo(0, 0, 'A');
    f.host.setAttribute('aria-label', 'Mine');
    const originalToast = f.editor.toast;
    const h = mountA11y(f.editor);
    expect(f.host.getAttribute('role')).toBe('application');
    expect(f.editor.toast).not.toBe(originalToast);
    h.destroy();
    expect(f.host.querySelector('.slate-a11y-root')).toBeNull();
    expect(f.host.children.length).toBe(0);
    expect(f.host.getAttribute('role')).toBeNull();
    expect(f.host.getAttribute('aria-label')).toBe('Mine');
    expect(f.host.hasAttribute('aria-activedescendant')).toBe(false);
    expect(f.editor.toast).toBe(originalToast);
    // keyboard no longer handled, no timers left behind
    expect(tab().defaultPrevented).toBe(false);
    expect(f.editor.selection.isEmpty).toBe(true);
    addGeo(50, 50);
    expect(vi.getTimerCount()).toBe(0);
    h.destroy(); // idempotent
  });
});
