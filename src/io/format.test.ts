import { describe, it, expect } from 'vitest';
import {
  CURRENT_VERSION,
  FormatError,
  assertPlainJson,
  assetIdsInUse,
  parseBoard,
  serialiseBoard,
} from '@/io/format';
import { createEmptyDoc, createStore } from '@/core/store';
import { registerAllShapeUtils } from '@/render/shapes/register';
import type { Doc } from '@/core/types';

registerAllShapeUtils();

const geo = (over: Record<string, unknown> = {}) => ({
  type: 'geo',
  geo: 'rect',
  x: 0,
  y: 0,
  w: 100,
  h: 80,
  style: {
    stroke: 't:accent1',
    fill: 't:surfaceAlt',
    fillStyle: 'solid',
    strokeWidth: 'm',
    dash: 'solid',
    sketchiness: 0,
  },
  label: {
    text: '',
    font: 'sans',
    fontSize: 14,
    bold: false,
    italic: false,
    align: 'center',
    valign: 'middle',
    color: 't:ink',
  },
  ...over,
});

describe('assertPlainJson — a Doc must survive a JSON round-trip', () => {
  it('accepts a real document built through the store', () => {
    const store = createStore(createEmptyDoc('Test'));
    store.transact('seed', (tx) => {
      tx.add(geo() as never);
      tx.add(geo({ x: 300 }) as never);
      tx.registerAsset({ id: 'abc', ext: 'png', w: 10, h: 10, bytes: 5 });
    });
    expect(() => assertPlainJson(store.doc, 'doc')).not.toThrow();
  });

  it.each([
    ['a Map', { shapes: new Map() }],
    ['a Set', { tags: new Set(['a']) }],
    ['a Date', { createdAt: new Date() }],
    ['a class instance', { camera: new (class Camera {})() }],
    ['a function', { onSave: () => undefined }],
  ])('rejects %s', (_label, value) => {
    expect(() => assertPlainJson(value)).toThrow(FormatError);
  });

  it('rejects a cyclic reference', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    expect(() => assertPlainJson(a)).toThrow(/cyclic/);
  });

  it('rejects NaN and Infinity, which JSON turns into null', () => {
    expect(() => assertPlainJson({ x: NaN })).toThrow(FormatError);
    expect(() => assertPlainJson({ x: Infinity })).toThrow(FormatError);
  });

  it('names the offending path so the problem is findable', () => {
    expect(() => assertPlainJson({ pages: [{ shapes: { a: { when: new Date() } } }] })).toThrow(
      /pages\[0\]\.shapes\.a\.when/
    );
  });
});

describe('parseBoard', () => {
  const wrap = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({
      version: CURRENT_VERSION,
      id: 'b_1',
      title: 'Board',
      createdAt: 1,
      modifiedAt: 2,
      assets: [],
      pages: [{ id: 'p_1', name: 'Page 1', shapes: {}, camera: {}, background: {} }],
      ...over,
    });

  it('round-trips a serialised document', () => {
    const store = createStore(createEmptyDoc('Round trip'));
    store.transact('seed', (tx) => tx.add(geo({ x: 42, y: 7 }) as never));
    const { doc } = parseBoard(serialiseBoard(store.doc));
    expect(doc.title).toBe('Round trip');
    const shapes = Object.values(doc.pages[0]!.shapes);
    expect(shapes).toHaveLength(1);
    expect(shapes[0]!.x).toBe(42);
  });

  it('rejects a file from a newer version rather than mangling it', () => {
    expect(() => parseBoard(wrap({ version: CURRENT_VERSION + 5 }))).toThrow(/newer version/);
  });

  it('rejects text that is not JSON at all', () => {
    expect(() => parseBoard('{ truncated mid-wr')).toThrow(FormatError);
  });

  it('gives an empty board a page instead of failing', () => {
    const { doc, repairs } = parseBoard(wrap({ pages: [] }));
    expect(doc.pages).toHaveLength(1);
    expect(repairs.join(' ')).toMatch(/no pages/);
  });

  it('drops unusable shapes but keeps repairable ones', () => {
    const { doc, repairs } = parseBoard(
      wrap({
        pages: [
          {
            id: 'p_1',
            name: 'P',
            shapes: {
              good: geo({ id: 'good' }),
              noType: { id: 'noType' },
              weird: { id: 'weird', type: 'teleporter' },
              fixable: geo({ id: 'fixable', x: 'banana', opacity: 55, w: -10 }),
            },
            camera: {},
            background: {},
          },
        ],
      })
    );
    const shapes = doc.pages[0]!.shapes;
    expect(Object.keys(shapes).sort()).toEqual(['fixable', 'good']);
    expect(shapes.fixable!.x).toBe(0);
    expect(shapes.fixable!.opacity).toBe(1);
    expect(shapes.fixable!.w).toBe(0);
    expect(repairs.length).toBeGreaterThanOrEqual(2);
  });

  it('re-roots a shape whose parent no longer exists', () => {
    const { doc, repairs } = parseBoard(
      wrap({
        pages: [
          { id: 'p_1', name: 'P', shapes: { a: geo({ id: 'a', parent: 'ghost' }) }, camera: {}, background: {} },
        ],
      })
    );
    expect(doc.pages[0]!.shapes.a!.parent).toBeNull();
    expect(repairs.join(' ')).toMatch(/re-rooted/);
  });

  it('breaks a parent cycle instead of hanging', () => {
    const { doc, repairs } = parseBoard(
      wrap({
        pages: [
          {
            id: 'p_1',
            name: 'P',
            shapes: { a: geo({ id: 'a', parent: 'b' }), b: geo({ id: 'b', parent: 'a' }) },
            camera: {},
            background: {},
          },
        ],
      })
    );
    const parents = Object.values(doc.pages[0]!.shapes).map((s) => s.parent);
    expect(parents.filter((p) => p === null).length).toBeGreaterThanOrEqual(1);
    expect(repairs.join(' ')).toMatch(/cycle/);
  });

  it('repairs a camera whose mantissa was never normalised', () => {
    const { doc } = parseBoard(
      wrap({
        pages: [{ id: 'p_1', name: 'P', shapes: {}, camera: { cx: 5, cy: 6, mantissa: 4000, decade: 2 }, background: {} }],
      })
    );
    const cam = doc.pages[0]!.camera;
    expect(cam.mantissa).toBeGreaterThanOrEqual(1);
    expect(cam.mantissa).toBeLessThan(10);
    expect(cam.cx).toBe(5);
  });

  it('keeps far-from-origin coordinates exactly', () => {
    const { doc } = parseBoard(
      wrap({
        pages: [
          { id: 'p_1', name: 'P', shapes: { a: geo({ id: 'a', x: 1e9, y: -1e9 }) }, camera: {}, background: {} },
        ],
      })
    );
    expect(doc.pages[0]!.shapes.a!.x).toBe(1e9);
    expect(doc.pages[0]!.shapes.a!.y).toBe(-1e9);
  });

  it('reconciles a shape whose record key disagrees with its id', () => {
    const { doc, repairs } = parseBoard(
      wrap({ pages: [{ id: 'p_1', name: 'P', shapes: { key1: geo({ id: 'other' }) }, camera: {}, background: {} }] })
    );
    expect(doc.pages[0]!.shapes.key1!.id).toBe('key1');
    expect(repairs.join(' ')).toMatch(/did not match/);
  });
});

describe('assetIdsInUse', () => {
  it('finds assets referenced by image shapes even if doc.assets is empty', () => {
    const doc = JSON.parse(
      JSON.stringify({
        version: 1,
        id: 'b',
        title: 't',
        createdAt: 0,
        modifiedAt: 0,
        assets: [],
        pages: [
          {
            id: 'p',
            name: 'P',
            shapes: {
              i1: { id: 'i1', type: 'image', parent: null, index: 'a1', x: 0, y: 0, w: 1, h: 1, rotation: 0, opacity: 1, locked: false, hidden: false, asset: 'sha-aaa', naturalW: 1, naturalH: 1, crop: { x: 0, y: 0, w: 1, h: 1 } },
            },
            camera: { cx: 0, cy: 0, mantissa: 1, decade: 0 },
            background: { kind: 'dots', step: 20, contrast: 0.5 },
          },
        ],
      })
    ) as Doc;
    expect(Array.from(assetIdsInUse(doc))).toEqual(['sha-aaa']);
  });
});
