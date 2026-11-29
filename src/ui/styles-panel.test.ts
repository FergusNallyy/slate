// @vitest-environment jsdom

import { describe, it, expect } from 'vitest';
import { createStore, createEmptyDoc } from '@/core/store';
import type { Store } from '@/core/store';
import { createHistory } from '@/core/history';
import type { History } from '@/core/history';
import type { Patch, Shape, ShapeId, ShapeStyle, TextProps, Transaction } from '@/core/types';
import type { Editor } from '@/editor';
import {
  applyStyle,
  commonValue,
  controlGroupsFor,
  duplicateSelection,
  mountStylesPanel,
  normaliseHex,
  patchFor,
  reorderSelection,
  summarize,
} from '@/ui/styles-panel';

const BASE_STYLE: ShapeStyle = {
  stroke: 't:ink',
  fill: 't:accent1',
  fillStyle: 'none',
  strokeWidth: 'm',
  dash: 'solid',
  sketchiness: 0,
};

const TEXT: TextProps = {
  text: '',
  font: 'sans',
  fontSize: 16,
  bold: false,
  italic: false,
  align: 'left',
  valign: 'middle',
  color: 't:ink',
};

interface Fixture {
  store: Store;
  history: History;
  editor: Editor;
  setSelection(ids: ShapeId[]): void;
}

/** A real store and history, plus a minimal editor stand-in for the panel. */
function setup(): Fixture {
  const store = createStore(createEmptyDoc());
  const history = createHistory(store);
  let ids: ShapeId[] = [];
  const selection = {
    get ids() {
      return ids;
    },
    get shapes() {
      return ids.map((id) => store.expect(id));
    },
    get bounds() {
      return null;
    },
    get rotation() {
      return 0;
    },
    get isEmpty() {
      return ids.length === 0;
    },
    set(next: ShapeId[]) {
      ids = [...next];
    },
    add() {},
    remove() {},
    toggle() {},
    clear() {},
    selectAll() {},
    has: (id: ShapeId) => ids.includes(id),
    subscribe: () => () => {},
  };
  const editor = {
    store,
    history,
    selection,
    camera: { cx: 0, cy: 0, mantissa: 1, decade: 0 },
    vw: 800,
    vh: 600,
    batch: <T,>(label: string, fn: () => T) => history.batch(label, fn),
  } as unknown as Editor;
  return {
    store,
    history,
    editor,
    setSelection(next) {
      ids = [...next];
    },
  };
}

function addGeo(store: Store, style: Partial<ShapeStyle> = {}, opacity = 1): ShapeId {
  return store.transact('seed', (tx) =>
    tx.add({
      type: 'geo',
      geo: 'rect',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      opacity,
      style: { ...BASE_STYLE, ...style },
      label: { ...TEXT },
    } as Partial<Shape> & Pick<Shape, 'type'>).id,
  );
}

function addNote(store: Store): ShapeId {
  return store.transact('seed', (tx) =>
    tx.add({ type: 'note', x: 0, y: 0, w: 160, h: 160, fill: 't:accent1', props: { ...TEXT } } as Partial<Shape> &
      Pick<Shape, 'type'>).id,
  );
}

function addArrow(store: Store): ShapeId {
  return store.transact('seed', (tx) =>
    tx.add({
      type: 'arrow',
      x: 0,
      y: 0,
      w: 100,
      h: 0,
      start: { kind: 'point', x: 0, y: 0 },
      end: { kind: 'point', x: 100, y: 0 },
      routing: 'straight',
      startHead: 'none',
      endHead: 'arrow',
      style: { ...BASE_STYLE },
      label: { ...TEXT },
    } as Partial<Shape> & Pick<Shape, 'type'>).id,
  );
}

function shapeOf(store: Store, id: ShapeId): Shape {
  return store.expect(id);
}

describe('commonValue', () => {
  it('returns nothing for an empty set', () => {
    expect(commonValue<string>([])).toEqual({ value: null, mixed: false });
  });

  it('returns the value for a single shape', () => {
    expect(commonValue(['t:ink'])).toEqual({ value: 't:ink', mixed: false });
  });

  it('returns the value when every shape agrees', () => {
    expect(commonValue([2, 2, 2])).toEqual({ value: 2, mixed: false });
  });

  it('reports mixed with no value when shapes disagree, never the first value', () => {
    expect(commonValue(['t:ink', 't:accent3'])).toEqual({ value: null, mixed: true });
  });
});

describe('controlGroupsFor', () => {
  it('shows nothing for an empty selection', () => {
    expect(controlGroupsFor([]).size).toBe(0);
  });

  it('shows every styled control for a geo shape', () => {
    expect([...controlGroupsFor(['geo'])].sort()).toEqual(['fillColor', 'fillStyle', 'opacity', 'stroke', 'text']);
  });

  it('shows only the intersection for a sticky note plus an arrow', () => {
    expect([...controlGroupsFor(['note', 'arrow'])].sort()).toEqual(['opacity', 'text']);
  });

  it('shows only opacity for an image', () => {
    expect([...controlGroupsFor(['image'])]).toEqual(['opacity']);
  });

  it('drops text for draw strokes, which carry no text', () => {
    expect([...controlGroupsFor(['geo', 'draw'])].sort()).toEqual(['fillColor', 'fillStyle', 'opacity', 'stroke']);
  });

  it('shows fill colour, not stroke, for a frame plus a note', () => {
    expect([...controlGroupsFor(['frame', 'note'])].sort()).toEqual(['fillColor', 'opacity']);
  });
});

describe('summarize', () => {
  it('reports mixed strokes and a shared opacity across shapes', () => {
    const f = setup();
    const a = addGeo(f.store, { stroke: 't:ink' }, 0.5);
    const b = addGeo(f.store, { stroke: 't:accent3' }, 0.5);
    const shapes = [shapeOf(f.store, a), shapeOf(f.store, b)];
    const sum = summarize(shapes, controlGroupsFor(['geo', 'geo']));
    expect(sum.stroke).toEqual({ value: null, mixed: true });
    expect(sum.opacity).toEqual({ value: 0.5, mixed: false });
  });

  it('omits keys whose group is not visible', () => {
    const f = setup();
    const a = addGeo(f.store);
    const sum = summarize([shapeOf(f.store, a)], controlGroupsFor(['image']));
    expect(sum.stroke).toBeUndefined();
    expect(sum.opacity).toBeDefined();
  });
});

describe('patchFor', () => {
  it('returns null when the shape does not support the changed key', () => {
    const f = setup();
    const n = addNote(f.store);
    expect(patchFor(shapeOf(f.store, n), { stroke: 't:accent3' })).toBeNull();
  });

  it('writes only the changed key for opacity', () => {
    const f = setup();
    const g = addGeo(f.store);
    const patch = patchFor(shapeOf(f.store, g), { opacity: 0.25 });
    expect(patch).toEqual({ opacity: 0.25 });
  });

  it('writes a note fill to the top-level fill, not style', () => {
    const f = setup();
    const n = addNote(f.store);
    expect(patchFor(shapeOf(f.store, n), { fill: 't:accent5' })).toEqual({ fill: 't:accent5' });
  });

  it('writes a text change to label on geo and props on note', () => {
    const f = setup();
    const g = addGeo(f.store);
    const n = addNote(f.store);
    expect(patchFor(shapeOf(f.store, g), { bold: true })).toEqual({ label: { ...TEXT, bold: true } });
    expect(patchFor(shapeOf(f.store, n), { bold: true })).toEqual({ props: { ...TEXT, bold: true } });
  });
});

describe('applying a change', () => {
  it('produces exactly one transaction touching every selected id', () => {
    const f = setup();
    const ids = [addGeo(f.store), addGeo(f.store), addGeo(f.store)];
    f.setSelection(ids);
    const txs: Transaction[] = [];
    f.store.subscribe((tx) => txs.push(tx));

    applyStyle(f.editor, ids, { stroke: 't:accent3' }, 'Stroke colour');

    expect(txs).toHaveLength(1);
    const touched = new Set(
      (txs[0]?.patches ?? []).filter((p: Patch) => p.op === 'update').map((p) => (p as { id: ShapeId }).id),
    );
    expect([...touched].sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const s = shapeOf(f.store, id);
      if (s.type === 'geo') expect(s.style.stroke).toBe('t:accent3');
    }
  });

  it('does not flatten mixed shapes when an unrelated key changes', () => {
    const f = setup();
    const a = addGeo(f.store, { stroke: 't:ink' });
    const b = addGeo(f.store, { stroke: 't:accent3' });
    applyStyle(f.editor, [a, b], { opacity: 0.4 }, 'Opacity');

    const sa = shapeOf(f.store, a);
    const sb = shapeOf(f.store, b);
    expect(sa.opacity).toBe(0.4);
    expect(sb.opacity).toBe(0.4);
    if (sa.type === 'geo' && sb.type === 'geo') {
      expect(sa.style.stroke).toBe('t:ink');
      expect(sb.style.stroke).toBe('t:accent3');
    }
  });

  it('is undone by a single undo step', () => {
    const f = setup();
    const ids = [addGeo(f.store), addGeo(f.store)];
    f.history.clear(); // the seed shapes are their own undo entry; measure from here
    applyStyle(f.editor, ids, { stroke: 't:accent6' }, 'Stroke colour');
    f.history.undo();
    for (const id of ids) {
      const s = shapeOf(f.store, id);
      if (s.type === 'geo') expect(s.style.stroke).toBe('t:ink');
    }
    expect(f.history.canUndo()).toBe(false);
  });

  it('coalesces a slider drag, sharing one coalesce key, into one undo entry', () => {
    const f = setup();
    const id = addGeo(f.store, {}, 1);
    f.history.clear(); // the seed shape is its own undo entry; measure from here
    f.setSelection([id]);
    applyStyle(f.editor, [id], { opacity: 0.8 }, 'Opacity', 'style:opacity:x');
    applyStyle(f.editor, [id], { opacity: 0.6 }, 'Opacity', 'style:opacity:x');
    applyStyle(f.editor, [id], { opacity: 0.4 }, 'Opacity', 'style:opacity:x');
    f.history.undo();
    expect(shapeOf(f.store, id).opacity).toBe(1);
    expect(f.history.canUndo()).toBe(false);
  });
});

describe('reorderSelection', () => {
  it('brings the selected shape to the front', () => {
    const f = setup();
    const a = addGeo(f.store);
    const b = addGeo(f.store);
    const c = addGeo(f.store);
    reorderSelection(f.editor, [a], 'front');
    expect(f.store.ordered().map((s) => s.id)).toEqual([b, c, a]);
  });
});

describe('duplicateSelection', () => {
  it('copies a frame with its child and remaps the child parent', () => {
    const f = setup();
    const frameId = f.store.transact('seed', (tx) => tx.add({ type: 'frame', x: 0, y: 0, w: 400, h: 300 } as Partial<Shape> &
      Pick<Shape, 'type'>).id);
    f.store.transact('seed', (tx) =>
      tx.add({
        type: 'geo',
        geo: 'rect',
        parent: frameId,
        x: 10,
        y: 10,
        w: 50,
        h: 50,
        style: { ...BASE_STYLE },
        label: { ...TEXT },
      } as Partial<Shape> & Pick<Shape, 'type'>),
    );
    const before = f.store.ordered().length;
    const created = duplicateSelection(f.editor, [frameId]);
    expect(created).toHaveLength(1);
    expect(f.store.ordered().length).toBe(before + 2);
    const newFrame = f.store.expect(created[0] as ShapeId);
    const newChild = f.store.ordered().find((s) => s.parent === newFrame.id);
    expect(newChild).toBeDefined();
    expect(newChild?.x).toBe(10 + 24);
  });
});

describe('normaliseHex', () => {
  it('accepts six or eight digit hex and lower-cases it', () => {
    expect(normaliseHex('#A1B2C3')).toBe('#a1b2c3');
    expect(normaliseHex('#a1b2c3ff')).toBe('#a1b2c3ff');
  });

  it('rejects anything else', () => {
    expect(normaliseHex('red')).toBeNull();
    expect(normaliseHex('#abc')).toBeNull();
    expect(normaliseHex('#gggggg')).toBeNull();
  });
});

describe('mountStylesPanel', () => {
  function groupVisible(root: HTMLElement, group: string): boolean {
    const sec = root.querySelector<HTMLElement>(`[data-group="${group}"]`);
    return sec !== null && !sec.hidden;
  }

  it('is hidden when the selection is empty', () => {
    const f = setup();
    const host = document.createElement('div');
    document.body.append(host);
    const panel = mountStylesPanel(f.editor, host);
    expect(panel.el.hidden).toBe(true);
    panel.dispose();
  });

  it('pressing the Style chip reopens the panel without reaching the canvas', () => {
    const f = setup();
    f.setSelection([addNote(f.store)]);
    const host = document.createElement('div');
    document.body.append(host);
    // Stands in for the tool manager: a press that reaches the host would
    // deselect and hide the chip before its click fires.
    let canvasPresses = 0;
    host.addEventListener('pointerdown', () => canvasPresses++);
    const panel = mountStylesPanel(f.editor, host);
    host.querySelector<HTMLButtonElement>('.sp-close')!.click();
    const chip = host.querySelector<HTMLButtonElement>('.sp-reopen')!;
    expect(panel.el.hidden).toBe(true);
    expect(chip.hidden).toBe(false);

    chip.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(canvasPresses).toBe(0);
    chip.click();
    expect(panel.el.hidden).toBe(false);
    expect(chip.hidden).toBe(true);
    panel.dispose();
  });

  it('shows only the intersection of controls for a note and an arrow', () => {
    const f = setup();
    const n = addNote(f.store);
    const a = addArrow(f.store);
    f.setSelection([n, a]);
    const host = document.createElement('div');
    document.body.append(host);
    const panel = mountStylesPanel(f.editor, host);
    expect(panel.el.hidden).toBe(false);
    expect(groupVisible(panel.el, 'stroke')).toBe(false);
    expect(groupVisible(panel.el, 'fillColor')).toBe(false);
    expect(groupVisible(panel.el, 'text')).toBe(true);
    expect(groupVisible(panel.el, 'opacity')).toBe(true);
    panel.dispose();
  });

  it('applies a swatch click to every selected shape in one transaction', () => {
    const f = setup();
    const ids = [addGeo(f.store, { stroke: 't:ink' }), addGeo(f.store, { stroke: 't:accent3' })];
    f.setSelection(ids);
    const host = document.createElement('div');
    document.body.append(host);
    const panel = mountStylesPanel(f.editor, host);

    const txs: Transaction[] = [];
    f.store.subscribe((tx) => txs.push(tx));
    const swatch = panel.el.querySelector<HTMLButtonElement>('button[aria-label="Stroke colour: accent5"]');
    expect(swatch).not.toBeNull();
    swatch?.click();

    expect(txs).toHaveLength(1);
    for (const id of ids) {
      const s = shapeOf(f.store, id);
      if (s.type === 'geo') expect(s.style.stroke).toBe('t:accent5');
    }
    panel.dispose();
  });
});
