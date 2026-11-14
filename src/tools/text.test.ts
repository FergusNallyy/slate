// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createEmptyDoc, createStore } from '@/core/store';
import { createCamera } from '@/core/camera';
import type { NoteShape, TextShape } from '@/core/types';
import { LINE_HEIGHT, commitText, makeMeasurer, overlayTransform, valignOffset, wrapText } from '@/ui/text-editor';
import { NOTE_COLORS, fitNoteFontSize, pickNoteColor } from '@/tools/note';
import { dragBox, isDrag } from '@/tools/text';

// 0.5em per char.
const measure = makeMeasurer((p) => (l: string) => l.length * p.fontSize * 0.5);

describe('wrapText', () => {
  const w = (l: string) => l.length * 10;
  it('does not wrap when maxWidth is null', () => {
    expect(wrapText('aaa bbb ccc', null, w)).toEqual(['aaa bbb ccc']);
  });
  it('wraps at word boundaries and honours newlines', () => {
    expect(wrapText('aaa bbb ccc', 70, w)).toEqual(['aaa bbb', 'ccc']);
    expect(wrapText('a\n\nb', 100, w)).toEqual(['a', '', 'b']);
  });
  it('hard-breaks an over-long word', () => {
    const lines = wrapText('abcdefghij', 30, w);
    expect(lines).toEqual(['abc', 'def', 'ghi', 'j']);
    for (const l of lines) expect(w(l)).toBeLessThanOrEqual(30);
  });
});

describe('measurer', () => {
  it('reports width of the widest line and height from line count', () => {
    const m = measure('ab\nabcd', { font: 'sans', fontSize: 20, bold: false, italic: false }, null);
    expect(m.w).toBe(40);
    expect(m.h).toBe(2 * 20 * LINE_HEIGHT);
  });
});

describe('fitNoteFontSize', () => {
  const props = { font: 'hand', bold: false, italic: false } as const;
  const box = { w: 200, h: 200 };
  it('keeps the max size when the text fits', () => {
    const r = fitNoteFontSize('hi', box, props, measure);
    expect(r.fontSize).toBe(28);
    expect(r.fits).toBe(true);
  });
  it('shrinks long text and the result actually fits', () => {
    const text = 'word '.repeat(60);
    const r = fitNoteFontSize(text, box, props, measure);
    expect(r.fontSize).toBeLessThan(28);
    expect(r.fontSize).toBeGreaterThanOrEqual(10);
    expect(r.fits).toBe(true);
    expect(r.height).toBeLessThanOrEqual(200 - 24);
    // Converged: a noticeably larger size would not fit.
    const bigger = measure(text, { ...props, fontSize: r.fontSize + 0.5 }, 176);
    expect(bigger.h > 176 || bigger.w > 176).toBe(true);
  });
  it('respects the floor and reports overflow', () => {
    const r = fitNoteFontSize('word '.repeat(2000), box, props, measure);
    expect(r.fontSize).toBe(10);
    expect(r.fits).toBe(false);
  });
  it('is monotonic in box size', () => {
    const text = 'the quick brown fox jumps over the lazy dog '.repeat(5);
    let prev = 0;
    for (let s = 80; s <= 400; s += 20) {
      const r = fitNoteFontSize(text, { w: s, h: s }, props, measure);
      expect(r.fontSize).toBeGreaterThanOrEqual(prev);
      prev = r.fontSize;
    }
  });
});

describe('note palette', () => {
  it('has 12 accent tokens and cycles', () => {
    expect(NOTE_COLORS).toHaveLength(12);
    expect(NOTE_COLORS[0]).toBe('t:accent1');
    expect(NOTE_COLORS[11]).toBe('t:accent12');
    expect(pickNoteColor(12)).toBe('t:accent1');
    expect(pickNoteColor(-1)).toBe('t:accent12');
  });
});

describe('overlayTransform', () => {
  it('translates to the screen position and scales by the camera', () => {
    const cam = createCamera(100, 50, 2);
    const t = overlayTransform(cam, 800, 600, { x: 110, y: 60, w: 10, h: 10 });
    expect(t.x).toBeCloseTo((110 - 100) * 2 + 400);
    expect(t.y).toBeCloseTo((60 - 50) * 2 + 300);
    expect(t.scale).toBe(2);
    expect(t.css).toBe('translate(420px, 320px) scale(2)');
  });
  it('tracks camera movement and zoom', () => {
    const box = { x: 0, y: 0, w: 1, h: 1 };
    const a = overlayTransform(createCamera(0, 0, 1), 100, 100, box);
    const b = overlayTransform(createCamera(10, 0, 4), 100, 100, box);
    expect(a.x).toBe(50);
    expect(b.x).toBeCloseTo(-10 * 4 + 50);
    expect(b.scale).toBe(4);
  });
  it('adds rotation about the box centre', () => {
    const t = overlayTransform(createCamera(), 0, 0, { x: 0, y: 0, w: 10, h: 20 }, 1);
    expect(t.css).toContain('rotate(1rad)');
    expect(t.css).toContain('translate(5px, 10px)');
  });
});

describe('valignOffset', () => {
  it('positions text vertically in a box', () => {
    expect(valignOffset('top', 100, 20)).toBe(0);
    expect(valignOffset('middle', 100, 20)).toBe(40);
    expect(valignOffset('bottom', 100, 20)).toBe(80);
    expect(valignOffset('middle', 10, 20)).toBe(0);
  });
});

describe('drag helpers', () => {
  it('distinguishes click from drag', () => {
    expect(isDrag({ x: 0, y: 0 }, { x: 2, y: 2 })).toBe(false);
    expect(isDrag({ x: 0, y: 0 }, { x: 10, y: 0 })).toBe(true);
  });
  it('normalises drag corners and enforces a min width', () => {
    expect(dragBox({ x: 100, y: 100 }, { x: 40, y: 60 })).toEqual({ x: 40, y: 60, w: 60, h: 40 });
    expect(dragBox({ x: 0, y: 0 }, { x: 5, y: 5 }).w).toBe(24);
  });
});

describe('commitText', () => {
  const props = {
    text: '', font: 'sans', fontSize: 20, bold: false, italic: false, align: 'left', valign: 'top', color: 't:ink',
  } as const;
  const make = (t: string) => ({
    type: 'text' as const,
    x: 0, y: 0, w: 1, h: 1, rotation: 0, opacity: 1, locked: false, hidden: false,
    props: { ...props, text: t },
    autoWidth: true,
  });

  it('does not create a shape for blank text', () => {
    const store = createStore(createEmptyDoc());
    const r = commitText(store, { shapeId: 's1', isNew: true, text: '  \n', measure, create: make });
    expect(r).toBe('discarded');
    expect(store.ordered()).toHaveLength(0);
  });
  it('creates a shape in one transaction for real text', () => {
    const store = createStore(createEmptyDoc());
    const v = store.version;
    commitText(store, { shapeId: 's1', isNew: true, text: 'hello', measure, create: make });
    expect(store.version).toBe(v + 1);
    expect((store.get('s1') as TextShape).props.text).toBe('hello');
  });
  it('deletes a NEW shape that is committed empty', () => {
    const store = createStore(createEmptyDoc());
    store.transact('seed', (tx) => void tx.add({ ...make('x'), id: 's1' }));
    expect(commitText(store, { shapeId: 's1', isNew: true, text: '', measure })).toBe('deleted');
    expect(store.get('s1')).toBeUndefined();
  });
  it('removes an emptied text shape but keeps an emptied note', () => {
    const store = createStore(createEmptyDoc());
    store.transact('seed', (tx) => {
      tx.add({ ...make('x'), id: 't1' });
      tx.add({
        type: 'note', id: 'n1', w: 200, h: 200, fill: 't:accent1', props: { ...props, text: 'x' },
      } as Partial<NoteShape> & { type: 'note' });
    });
    expect(commitText(store, { shapeId: 't1', isNew: false, text: '', measure })).toBe('deleted');
    expect(commitText(store, { shapeId: 'n1', isNew: false, text: '', measure })).toBe('updated');
    expect(store.get('n1')).toBeDefined();
  });
  it('refits auto-width text to the measured width', () => {
    const store = createStore(createEmptyDoc());
    store.transact('seed', (tx) => void tx.add({ ...make('x'), id: 't1' }));
    commitText(store, { shapeId: 't1', isNew: false, text: 'abcd', measure });
    const s = store.get('t1') as TextShape;
    expect(s.w).toBe(40);
    expect(s.h).toBe(20 * LINE_HEIGHT);
  });
});
