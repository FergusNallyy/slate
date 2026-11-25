import { describe, it, expect } from 'vitest';
import { CURRENT_VERSION, parseBoard, serialiseBoard } from '@/io/format';
import { isValidIndex } from '@/core/ids';

type Raw = Record<string, unknown>;

const shape = (id: string, index: unknown, parent: string | null = null): Raw => ({
  id,
  type: 'geo',
  geo: 'rect',
  parent,
  index,
  x: 0,
  y: 0,
  w: 10,
  h: 10,
  rotation: 0,
  opacity: 1,
  locked: false,
  hidden: false,
});

const board = (shapes: Raw[], version: number | undefined = 1, extraPages: Raw[] = []): string => {
  const rec: Record<string, Raw> = {};
  for (const s of shapes) rec[s.id as string] = s;
  return JSON.stringify({
    ...(version === undefined ? {} : { version }),
    id: 'b_1',
    title: 'T',
    createdAt: 1,
    modifiedAt: 2,
    assets: [],
    pages: [{ id: 'p_1', name: 'P', shapes: rec, camera: {}, background: {} }, ...extraPages],
  });
};

/** Sibling ids of `parent` in z-order, using the parsed doc's keys. */
function order(doc: ReturnType<typeof parseBoard>['doc'], parent: string | null, page = 0): string[] {
  return Object.values(doc.pages[page]!.shapes)
    .filter((s) => s.parent === parent)
    .sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0))
    .map((s) => s.id);
}

describe('format version', () => {
  it('is at least 2 (length-prefixed indices)', () => {
    expect(CURRENT_VERSION).toBeGreaterThanOrEqual(2);
  });
});

describe('v1 -> v2 index migration', () => {
  it('preserves exact order, including old keys that are invalid in v2', () => {
    // Old-scheme keys: includes 'V' (old first key), 'z', 'a', odd lengths.
    const oldKeys = ['V', 'a', 'a0', 'a05', 'a1', 'aV', 'b', 'k', 'zz', 'z', 'zzz', 'zzzV'];
    const expected = [...oldKeys].sort(); // plain string compare
    // Insert in scrambled order so record order != z-order.
    const scrambled = oldKeys.map((k, i) => [i * 7919 % 13, k] as const).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
    const ids = new Map(oldKeys.map((k, i) => [k, `s${i}`]));
    const { doc, fromVersion } = parseBoard(board(scrambled.map((k) => shape(ids.get(k)!, k))));
    expect(fromVersion).toBe(1);
    expect(doc.version).toBe(CURRENT_VERSION);
    expect(order(doc, null)).toEqual(expected.map((k) => ids.get(k)));
    for (const s of Object.values(doc.pages[0]!.shapes)) expect(isValidIndex(s.index)).toBe(true);
  });

  it('breaks exact-key ties deterministically by id', () => {
    const { doc } = parseBoard(board([shape('c', 'a1'), shape('a', 'a1'), shape('b', 'a1')]));
    expect(order(doc, null)).toEqual(['a', 'b', 'c']);
  });

  it('keeps nested parents and each sibling group separately ordered', () => {
    const shapes = [
      shape('f', 'a2'),
      shape('g', 'a1'),
      shape('c2', 'zz', 'f'),
      shape('c1', 'V', 'f'),
      shape('c3', 'zzzz', 'f'),
      shape('d2', 'b', 'g'),
      shape('d1', 'a', 'g'),
      shape('gc', 'a', 'c1'),
    ];
    const { doc } = parseBoard(board(shapes));
    expect(order(doc, null)).toEqual(['g', 'f']);
    expect(order(doc, 'f')).toEqual(['c1', 'c2', 'c3']);
    expect(order(doc, 'g')).toEqual(['d1', 'd2']);
    expect(order(doc, 'c1')).toEqual(['gc']);
  });

  it('migrates every page', () => {
    const second: Raw = { id: 'p_2', name: 'Q', shapes: { x: shape('x', 'z'), y: shape('y', 'V') }, camera: {}, background: {} };
    const { doc } = parseBoard(board([shape('a', 'b'), shape('b', 'a')], 1, [second]));
    expect(order(doc, null, 0)).toEqual(['b', 'a']);
    expect(order(doc, null, 1)).toEqual(['y', 'x']);
  });

  it('treats a missing version as v1', () => {
    const { doc, fromVersion } = parseBoard(board([shape('a', 'zz'), shape('b', 'V')], undefined));
    expect(fromVersion).toBe(1);
    expect(order(doc, null)).toEqual(['b', 'a']);
  });

  it('is idempotent: re-serialising and re-parsing changes nothing', () => {
    const first = parseBoard(board([shape('a', 'zz'), shape('b', 'V'), shape('c', 'a1', 'a')])).doc;
    const text = serialiseBoard(first);
    const second = parseBoard(text);
    expect(second.fromVersion).toBe(CURRENT_VERSION);
    expect(second.repairs).toEqual([]);
    expect(second.doc.pages[0]!.shapes).toEqual(first.pages[0]!.shapes);
    expect(serialiseBoard(second.doc)).toBe(text);
  });

  it('leaves a sound v2 board byte-for-byte alone', () => {
    const shapes = [shape('a', 'a0'), shape('b', 'a0V'), shape('c', 'a1'), shape('d', 'b00')];
    const { doc, repairs } = parseBoard(board(shapes, CURRENT_VERSION));
    expect(repairs).toEqual([]);
    expect(Object.values(doc.pages[0]!.shapes).map((s) => s.index).sort()).toEqual(['a0', 'a0V', 'a1', 'b00']);
  });

  it('rejects a doc newer than we understand, untouched', () => {
    expect(() => parseBoard(board([shape('a', 'a0')], CURRENT_VERSION + 1))).toThrow(/newer version/);
  });

  it('re-roots orphans without colliding with real root shapes', () => {
    const { doc } = parseBoard(board([shape('r', 'b'), shape('o', 'a', 'ghost')]));
    expect(order(doc, null)).toEqual(['o', 'r']);
    const idx = Object.values(doc.pages[0]!.shapes).map((s) => s.index);
    expect(new Set(idx).size).toBe(2);
  });

  it('survives junk in the shapes record', () => {
    const text = JSON.stringify({
      version: 1,
      pages: [{ id: 'p', shapes: { a: shape('a', 'b'), junk: 5, n: null, b: shape('b', 'a') } }],
    });
    const { doc } = parseBoard(text);
    expect(order(doc, null)).toEqual(['b', 'a']);
  });

  it('migrates a 20,000-shape old-scheme board quickly and keeps order', () => {
    const N = 20000;
    const rec: Raw[] = [];
    // Old appended keys: grow linearly, so build long keys like the old scheme did.
    let k = 'a';
    const keys: string[] = [];
    for (let i = 0; i < N; i += 1) {
      k = k.slice(0, -1) + String.fromCharCode(k.charCodeAt(k.length - 1) + 1);
      if (k.endsWith('{')) k = k.slice(0, -1) + 'z' + 'V';
      keys.push(k);
    }
    keys.sort();
    // Shuffled record order.
    for (let i = 0; i < N; i += 1) rec.push(shape(`s${i}`, keys[i]));
    rec.reverse();
    const text = board(rec);
    const t0 = performance.now();
    const { doc } = parseBoard(text);
    const ms = performance.now() - t0;
    const got = order(doc, null);
    expect(got).toHaveLength(N);
    expect(got).toEqual(Array.from({ length: N }, (_, i) => `s${i}`));
    const maxLen = Math.max(...Object.values(doc.pages[0]!.shapes).map((s) => s.index.length));
    expect(maxLen).toBeLessThanOrEqual(4);
    expect(ms).toBeLessThan(3000);
  });
});

describe('index repair on current-version boards', () => {
  it('re-numbers a group with invalid keys, preserving order (e.g. stress-style keys)', () => {
    const shapes = [shape('a', 'a0000002'), shape('b', 'a0000000'), shape('c', 'a0000001')];
    const { doc, repairs } = parseBoard(board(shapes, CURRENT_VERSION));
    expect(order(doc, null)).toEqual(['b', 'c', 'a']);
    expect(repairs.join(' ')).toMatch(/stacking order/);
  });

  it('re-numbers duplicates deterministically', () => {
    const { doc } = parseBoard(board([shape('y', 'a1'), shape('x', 'a1'), shape('z', 'a5')], CURRENT_VERSION));
    expect(order(doc, null)).toEqual(['x', 'y', 'z']);
  });

  it('gives shapes with no index a valid key', () => {
    const s = shape('a', undefined);
    delete s.index;
    const { doc } = parseBoard(board([s, shape('b', 'a2')], CURRENT_VERSION));
    for (const sh of Object.values(doc.pages[0]!.shapes)) expect(isValidIndex(sh.index)).toBe(true);
  });
});

describe('journal-style wrappers', () => {
  it('a journaled old-format doc (as read by readJournal) ends up valid', () => {
    // fs readJournal does parseBoard(JSON.stringify(entry.doc)).
    const entry = { at: 1, doc: JSON.parse(board([shape('a', 'zz'), shape('b', 'V')])) };
    const { doc } = parseBoard(JSON.stringify(entry.doc));
    expect(order(doc, null)).toEqual(['b', 'a']);
    expect(Object.values(doc.pages[0]!.shapes).every((s) => isValidIndex(s.index))).toBe(true);
  });
});
