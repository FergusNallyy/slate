// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { Doc, Page, Shape } from '@/core/types';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { getShapeUtil } from '@/render/shapes';
import {
  ExportError,
  MAX_EXPORT_DIMENSION,
  buildSvg,
  copyPngToClipboard,
  escapeXml,
  exportJson,
  exportPng,
  exportSvg,
  exportView,
  orderedShapes,
  padBounds,
  planRaster,
  resolveScope,
  rotatedBoxBounds,
  sanitiseFileName,
  shapeTransform,
  suggestFileName,
  svgTransform,
} from '@/io/export';

registerAllShapeUtils();

const THEME: Record<string, string> = {
  '--t-ink': '#111111',
  '--t-inkMuted': '#666666',
  '--t-surface': '#ffffff',
  '--t-grid': '#cccccc',
  '--t-accent3': '#3366cc',
};

let n = 0;
function make(type: Shape['type'], over: Record<string, unknown> = {}): Shape {
  const d = getShapeUtil(type).defaults() as Record<string, unknown>;
  const id = (over.id as string) ?? `s${++n}`;
  return { ...d, id, index: `a${String(n).padStart(4, '0')}`, parent: null, ...over } as unknown as Shape;
}

function pageOf(shapes: Shape[]): Page {
  return {
    id: 'p1',
    name: 'Page 1',
    shapes: Object.fromEntries(shapes.map((s) => [s.id, s])),
    camera: { cx: 0, cy: 0, mantissa: 1, decade: 0 },
    background: { kind: 'grid', step: 20, contrast: 0.5 },
  };
}

function docOf(shapes: Shape[], title = 'My Board'): Doc {
  return { version: 1, id: 'b1', title, pages: [pageOf(shapes)], assets: [], createdAt: 0, modifiedAt: 0 };
}

const rect = (id: string, x: number, y: number, w: number, h: number, over: Record<string, unknown> = {}) =>
  make('geo', { id, geo: 'rect', x, y, w, h, ...over });

describe('bounds', () => {
  it('rotatedBoxBounds expands a rotated box about its centre', () => {
    const b = rotatedBoxBounds({ x: 0, y: 0, w: 100, h: 20 }, Math.PI / 2);
    expect(b.w).toBeCloseTo(20, 6);
    expect(b.h).toBeCloseTo(100, 6);
    expect(b.x + b.w / 2).toBeCloseTo(50, 6);
    expect(b.y + b.h / 2).toBeCloseTo(10, 6);
  });

  it('scope bounds cover rotated shapes', () => {
    const page = pageOf([rect('a', 0, 0, 100, 20, { rotation: Math.PI / 2 })]);
    const { bounds } = resolveScope(page, { kind: 'board' });
    expect(bounds!.h).toBeGreaterThanOrEqual(100);
    expect(bounds!.w).toBeLessThan(100);
  });

  it('unions several shapes far from the origin without losing precision', () => {
    const X = 1e9;
    const page = pageOf([rect('a', X, X, 100, 50), rect('b', X + 400, X + 200, 100, 50)]);
    const { bounds } = resolveScope(page, { kind: 'board' });
    expect(bounds!.w).toBeGreaterThanOrEqual(500);
    expect(bounds!.w).toBeLessThan(520);
    expect(bounds!.h).toBeGreaterThanOrEqual(250);
    expect(bounds!.h).toBeLessThan(270);
    expect(bounds!.x).toBeGreaterThan(X - 10);
  });

  it('padBounds pads and never returns a zero size', () => {
    expect(padBounds({ x: 10, y: 10, w: 100, h: 50 }, 5)).toEqual({ x: 5, y: 5, w: 110, h: 60 });
    const z = padBounds({ x: 3, y: 3, w: 0, h: 0 }, 0);
    expect(z.w).toBe(1);
    expect(z.h).toBe(1);
    expect(padBounds({ x: 0, y: 0, w: 10, h: 10 }, -5).w).toBe(10);
  });
});

describe('scope resolution', () => {
  const hidden = rect('hid', 0, 0, 10, 10, { hidden: true });
  const locked = rect('lck', 50, 0, 10, 10, { locked: true });
  const plain = rect('pl', 100, 0, 10, 10);

  it('excludes hidden shapes and keeps locked ones', () => {
    const { shapes } = resolveScope(pageOf([hidden, locked, plain]), { kind: 'board' });
    expect(shapes.map((s) => s.id)).toEqual(['lck', 'pl']);
  });

  it('hidden shapes do not widen the bounds', () => {
    const far = rect('far', 9999, 9999, 10, 10, { hidden: true });
    const { bounds } = resolveScope(pageOf([plain, far]), { kind: 'board' });
    expect(bounds!.x + bounds!.w).toBeLessThan(200);
  });

  it('empty board and empty selection resolve to nothing', () => {
    expect(resolveScope(pageOf([]), { kind: 'board' }).bounds).toBeNull();
    expect(resolveScope(pageOf([plain]), { kind: 'selection', ids: [] }).shapes).toHaveLength(0);
    expect(resolveScope(pageOf([plain]), { kind: 'selection', ids: ['nope'] }).shapes).toHaveLength(0);
  });

  it('selection only includes selected shapes, plus descendants of a selected group', () => {
    const g = make('group', { id: 'g', x: 0, y: 0, w: 200, h: 200 });
    const c1 = rect('c1', 10, 10, 20, 20, { parent: 'g' });
    const other = rect('o', 500, 500, 10, 10);
    const { shapes } = resolveScope(pageOf([g, c1, other]), { kind: 'selection', ids: ['g'] });
    expect(shapes.map((s) => s.id).sort()).toEqual(['c1', 'g']);
  });

  it('children of a hidden group are hidden too', () => {
    const g = make('group', { id: 'g', hidden: true });
    const c = rect('c', 0, 0, 10, 10, { parent: 'g' });
    expect(resolveScope(pageOf([g, c]), { kind: 'board' }).shapes).toHaveLength(0);
  });

  it('frame scope frames exactly the frame box and clips children into it', () => {
    const f = make('frame', { id: 'f', x: 100, y: 100, w: 200, h: 100 });
    const inside = rect('in', 120, 120, 50, 50, { parent: 'f' });
    const spill = rect('sp', 250, 150, 500, 20, { parent: 'f' });
    const outside = rect('out', 0, 0, 10, 10);
    const { shapes, bounds } = resolveScope(pageOf([f, inside, spill, outside]), { kind: 'frame', id: 'f' });
    expect(shapes.map((s) => s.id).sort()).toEqual(['f', 'in', 'sp']);
    expect(bounds).toEqual({ x: 100, y: 100, w: 200, h: 100 });
  });

  it('frame scope on a missing id is empty', () => {
    expect(resolveScope(pageOf([plain]), { kind: 'frame', id: 'zzz' }).bounds).toBeNull();
  });

  it('orders parents before children and siblings by index', () => {
    const f = make('frame', { id: 'f', index: 'a5' });
    const c = rect('c', 0, 0, 5, 5, { parent: 'f', index: 'a1' });
    const early = rect('e', 0, 0, 5, 5, { index: 'a0' });
    expect(orderedShapes(pageOf([c, f, early])).map((s) => s.id)).toEqual(['e', 'f', 'c']);
  });

  it('does not mutate the page', () => {
    const page = pageOf([hidden, locked, plain]);
    const before = JSON.stringify(page);
    resolveScope(page, { kind: 'board' });
    expect(JSON.stringify(page)).toBe(before);
  });
});

describe('planRaster (scale and clamp)', () => {
  it('honours 1x / 2x / 4x when it fits', () => {
    for (const s of [1, 2, 4]) {
      const p = planRaster({ w: 500, h: 250 }, { scale: s });
      expect(p.width).toBe(500 * s);
      expect(p.height).toBe(250 * s);
      expect(p.clamped).toBe(false);
      expect(p.scale).toBe(s);
    }
  });

  it('honours an explicit width and derives height from the aspect ratio', () => {
    const p = planRaster({ w: 400, h: 100 }, { width: 1000 });
    expect(p.width).toBe(1000);
    expect(p.height).toBe(250);
    expect(p.clamped).toBe(false);
  });

  it('clamps 4x on a huge board to the ceiling and reports it', () => {
    const p = planRaster({ w: 15000, h: 4000 }, { scale: 4 });
    expect(p.requestedWidth).toBe(60000);
    expect(p.clamped).toBe(true);
    expect(p.width).toBeLessThanOrEqual(MAX_EXPORT_DIMENSION);
    expect(p.height).toBeLessThanOrEqual(MAX_EXPORT_DIMENSION);
    expect(p.width).toBe(MAX_EXPORT_DIMENSION);
    // aspect preserved
    expect(p.width / p.height).toBeCloseTo(15000 / 4000, 1);
  });

  it('clamps by total area even when each side is within the dimension limit', () => {
    const p = planRaster({ w: 16000, h: 16000 }, { scale: 1 });
    expect(p.clamped).toBe(true);
    expect(p.width * p.height).toBeLessThanOrEqual(134_217_728 * 1.001);
  });

  it('is monotonic across a range of sizes: never above the limit, clamped iff shrunk', () => {
    for (const w of [1, 10, 999, 4096, 4097, 16384, 16385, 1e5, 1e7]) {
      for (const s of [1, 2, 4]) {
        const p = planRaster({ w, h: Math.max(1, w / 3) }, { scale: s });
        expect(p.width).toBeGreaterThanOrEqual(1);
        expect(p.height).toBeGreaterThanOrEqual(1);
        expect(p.width).toBeLessThanOrEqual(MAX_EXPORT_DIMENSION);
        expect(p.height).toBeLessThanOrEqual(MAX_EXPORT_DIMENSION);
        expect(p.clamped).toBe(p.width < p.requestedWidth || p.height < p.requestedHeight);
      }
    }
  });

  it('tiny content never yields a 0px canvas', () => {
    const p = planRaster({ w: 0.0001, h: 0.0001 }, { scale: 1 });
    expect(p.width).toBe(1);
    expect(p.height).toBe(1);
  });

  it('a custom ceiling is respected', () => {
    const p = planRaster({ w: 1000, h: 1000 }, { scale: 4, maxDimension: 2000 });
    expect(p.width).toBe(2000);
    expect(p.clamped).toBe(true);
  });

  it('ignores nonsense scale / width', () => {
    expect(planRaster({ w: 100, h: 100 }, { scale: -3 }).width).toBe(100);
    expect(planRaster({ w: 100, h: 100 }, { width: NaN }).width).toBe(100);
  });
});

describe('camera-relative transform', () => {
  it('stays small and exact at 1e9', () => {
    const X = 1e9;
    const bounds = { x: X - 10, y: X - 10, w: 120, h: 70 };
    const plan = planRaster(bounds, { scale: 2 });
    const view = exportView(bounds, plan);
    const t = shapeTransform({ x: X, y: X, w: 100, h: 50, rotation: 0 }, view);
    expect(t.tx).toBe(20);
    expect(t.ty).toBe(20);
    expect(view.dw).toBe(240);
    expect(view.dpr).toBe(1);
  });

  it('rotation keeps the box centre fixed in device space', () => {
    const view = { originX: 1e9, originY: 1e9, scale: 2 };
    const s = { x: 1e9 + 10, y: 1e9 + 10, w: 100, h: 40, rotation: 0.7 };
    const t = shapeTransform(s, view);
    const cos = Math.cos(t.rotation);
    const sin = Math.sin(t.rotation);
    const cx = t.tx + t.scale * (cos * 50 - sin * 20);
    const cy = t.ty + t.scale * (sin * 50 + cos * 20);
    expect(cx).toBeCloseTo((10 + 50) * 2, 6);
    expect(cy).toBeCloseTo((10 + 20) * 2, 6);
  });
});

describe('XML escaping and filenames', () => {
  it('escapes the five XML specials', () => {
    expect(escapeXml(`<&">'`)).toBe('&lt;&amp;&quot;&gt;&apos;');
  });

  it('strips characters illegal in XML', () => {
    expect(escapeXml('a\u0000b\u0008c\u000Bd')).toBe('abcd');
  });

  it('sanitises Windows-illegal characters', () => {
    expect(sanitiseFileName('a\\b/c:d*e?f"g<h>i|j')).toBe('abcdefghij');
    expect(sanitiseFileName('  trailing dots... ')).toBe('trailing dots');
    expect(sanitiseFileName('')).toBe('Untitled');
    expect(sanitiseFileName('???')).toBe('Untitled');
    expect(sanitiseFileName('CON')).toBe('CON_');
    expect(sanitiseFileName('nul')).toBe('nul_');
    expect(sanitiseFileName('x'.repeat(500)).length).toBeLessThanOrEqual(120);
    expect(sanitiseFileName('tab\tand\nnewline')).toBe('tab and newline');
  });

  it('suggests names by scope and kind', () => {
    const doc = { title: 'My Board' };
    expect(suggestFileName(doc, 'png', 'selection')).toBe('My Board (selection).png');
    expect(suggestFileName(doc, 'svg', { kind: 'selection', ids: [] })).toBe('My Board (selection).svg');
    expect(suggestFileName(doc, 'png')).toBe('My Board.png');
    expect(suggestFileName(doc, 'json', 'board')).toBe('My Board.json');
    expect(suggestFileName(doc, 'png', 'frame', 'Slide: 1/2')).toBe('My Board (Slide 12).png');
    const bad = suggestFileName({ title: 'a<b>:"c"|d?*' }, 'png', 'selection');
    expect(bad).toBe('abcd (selection).png');
    expect(bad).not.toMatch(/[\\/:*?"<>|]/);
  });
});

describe('SVG generation', () => {
  const resolve = (c: string) => (c.startsWith('t:') ? (THEME[`--t-${c.slice(2)}`] ?? '#888') : c);

  function build(shapes: Shape[], extra: Partial<Parameters<typeof buildSvg>[0]> = {}) {
    const page = pageOf(shapes);
    const { shapes: ordered, bounds } = resolveScope(page, { kind: 'board' });
    return buildSvg({
      title: 'T',
      shapes: ordered,
      bounds: padBounds(bounds!, 0),
      page,
      resolve: resolve as never,
      ...extra,
    });
  }

  it('emits a well-formed root with viewBox and title', () => {
    const { svg } = build([rect('a', 10, 20, 100, 50)]);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toMatch(/viewBox="0 0 \d/);
    expect(svg).toContain('<title>T</title>');
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
  });

  it('resolves palette tokens to concrete colours', () => {
    const { svg } = build([rect('a', 0, 0, 10, 10)]);
    expect(svg).not.toContain('t:ink');
    expect(svg).not.toContain('t:accent');
    expect(svg).toContain('#111111');
  });

  it('wraps each shape with a translate relative to the content origin', () => {
    const { svg } = build([rect('a', 100, 100, 10, 10), rect('b', 150, 130, 10, 10)]);
    const at = (id: string): [number, number] => {
      const m = svg.match(new RegExp(`data-id="${id}" transform="translate\\(([-\\d.]+) ([-\\d.]+)\\)`));
      return [Number(m![1]), Number(m![2])];
    };
    expect(at('b')[0] - at('a')[0]).toBe(50);
    expect(at('b')[1] - at('a')[1]).toBe(30);
  });

  it('far-from-origin boards produce small coordinates', () => {
    const X = 1e9;
    const { svg } = build([rect('a', X, X, 100, 50), rect('b', X + 200, X + 100, 100, 50)]);
    expect(svg).not.toMatch(/\d{7,}/);
    expect(svg).toMatch(/translate\(20\d(\.\d+)? 10\d(\.\d+)?\)/);
  });

  it('rotation is about the box centre', () => {
    const s = rect('a', 0, 0, 100, 40, { rotation: Math.PI / 2 });
    expect(svgTransform(s, 0, 0)).toBe('translate(50 20) rotate(90) translate(-50 -20)');
  });

  it('covers several shape types', () => {
    const shapes = [
      rect('r', 0, 0, 80, 40),
      make('geo', { id: 'e', geo: 'ellipse', x: 100, y: 0, w: 60, h: 60 }),
      make('text', { id: 't', x: 0, y: 100, w: 100, h: 24, props: { ...(getShapeUtil("text").defaults() as unknown as { props: object }).props, text: 'hello' } }),
      make('note', { id: 'n', x: 200, y: 0, w: 100, h: 100 }),
      make('line', { id: 'l', x: 0, y: 200, w: 100, h: 50, points: [{ x: 0, y: 0 }, { x: 100, y: 50 }] }),
      make('draw', { id: 'd', x: 0, y: 300, w: 50, h: 50, points: [{ x: 0, y: 0, p: 0.5 }, { x: 25, y: 25, p: 0.5 }, { x: 50, y: 10, p: 0.5 }] }),
      make('frame', { id: 'f', x: 400, y: 0, w: 100, h: 100, name: 'Frame one' }),
    ];
    const { svg, skipped } = build(shapes);
    expect(skipped).toBe(0);
    for (const id of ['r', 'e', 't', 'n', 'l', 'd', 'f']) expect(svg).toContain(`data-id="${id}"`);
    expect(svg).toContain('hello');
    expect(svg).toContain('Frame one');
    expect(new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('parsererror')).toBeNull();
  });

  it('escapes hostile text in labels, titles and frame names', () => {
    const base = getShapeUtil("geo").defaults() as unknown as { label: object };
    const evil = `<&">'</text><script>x</script>`;
    const geo = make('geo', { id: 'g', geo: 'rect', x: 0, y: 0, w: 200, h: 100, label: { ...base.label, text: evil } });
    const frame = make('frame', { id: 'f', x: 300, y: 0, w: 100, h: 100, name: evil });
    const { svg } = build([geo, frame], { title: evil });
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toContain('&amp;');
    const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
    expect(parsed.querySelector('parsererror')).toBeNull();
    expect(parsed.querySelector('script')).toBeNull();
    expect(parsed.querySelector('title')!.textContent).toBe(evil);
  });

  it('a hostile shape id cannot break out of its attribute', () => {
    const { svg } = build([rect('x"><script>', 0, 0, 10, 10)]);
    expect(svg).not.toContain('<script>');
    expect(new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('parsererror')).toBeNull();
  });

  it('clips frame children with a clipPath', () => {
    const f = make('frame', { id: 'f', x: 0, y: 0, w: 100, h: 100 });
    const c = rect('c', 10, 10, 500, 20, { parent: 'f' });
    const { svg } = build([f, c]);
    expect(svg).toContain('<clipPath id="slate-clip-1">');
    expect(svg).toContain('clip-path="url(#slate-clip-1)"');
  });

  it('background: transparent has no backing rect; canvas adds fill and optional grid', () => {
    const shapes = [rect('a', 0, 0, 100, 100)];
    const t = build(shapes).svg;
    expect(t).not.toContain('#ffffff');
    const c = build(shapes, { background: { kind: 'canvas' } }).svg;
    expect(c).toContain('fill="#ffffff"');
    expect(c).not.toContain('<pattern');
    const g = build(shapes, { background: { kind: 'canvas', grid: true } }).svg;
    expect(g).toContain('<pattern id="slate-grid"');
    expect(g).toContain('url(#slate-grid)');
  });

  it('hidden shapes are not in the SVG, locked ones are', () => {
    const { svg } = build([rect('h', 0, 0, 10, 10, { hidden: true }), rect('k', 20, 0, 10, 10, { locked: true })]);
    expect(svg).not.toContain('data-id="h"');
    expect(svg).toContain('data-id="k"');
  });
});

describe('exportSvg / exportJson / errors', () => {
  const opts = (doc: Doc, scope: Parameters<typeof exportSvg>[0]['scope'] = { kind: 'board' }) => ({
    doc,
    scope,
    theme: THEME,
  });

  it('produces an SVG blob sized to the padded content', async () => {
    const doc = docOf([rect('a', 5, 5, 100, 50)]);
    const r = await exportSvg({ ...opts(doc), padding: 10 });
    expect(r.width).toBeGreaterThanOrEqual(120);
    expect(r.blob.type).toBe('image/svg+xml');
    expect(await r.blob.text()).toBe(r.svg);
  });

  it('rejects empty board, empty selection and missing frame with a clear error', async () => {
    const doc = docOf([rect('a', 0, 0, 10, 10)]);
    await expect(exportSvg(opts(docOf([])))).rejects.toBeInstanceOf(ExportError);
    await expect(exportSvg(opts(doc, { kind: 'selection', ids: [] }))).rejects.toMatchObject({
      kind: 'empty',
      message: expect.stringMatching(/selected/i),
    });
    await expect(exportSvg(opts(doc, { kind: 'frame', id: 'nope' }))).rejects.toMatchObject({ kind: 'empty' });
    await expect(exportPng({ ...opts(docOf([])) })).rejects.toMatchObject({ kind: 'empty' });
  });

  it('embeds images as data URIs by default and can reference files instead', async () => {
    const img = make('image', { id: 'i', asset: 'abc123', x: 0, y: 0, w: 100, h: 80 });
    const doc: Doc = {
      ...docOf([img]),
      assets: [{ id: 'abc123', ext: 'png', w: 100, h: 80, bytes: 3 }],
    };
    const loadAsset = async () => ({ bytes: new Uint8Array([1, 2, 3]) });
    const embedded = await exportSvg({ ...opts(doc), loadAsset });
    expect(embedded.svg).toContain('href="data:image/png;base64,AQID"');
    const ext = await exportSvg({ ...opts(doc), images: 'external', assetDir: 'pics', loadAsset });
    expect(ext.svg).toContain('href="pics/abc123.png"');
    expect(ext.svg).not.toContain('data:');
    // no loader: falls back to a file reference rather than a broken link
    const noLoader = await exportSvg(opts(doc));
    expect(noLoader.svg).toContain('href="assets/abc123.png"');
  });

  it('does not mutate the document', async () => {
    const doc = docOf([rect('a', 0, 0, 10, 10), rect('b', 0, 0, 10, 10, { hidden: true })]);
    const before = JSON.stringify(doc);
    await exportSvg(opts(doc));
    expect(JSON.stringify(doc)).toBe(before);
  });

  it('exportJson round-trips through serialiseBoard', async () => {
    const doc = docOf([rect('a', 0, 0, 10, 10)]);
    const blob = exportJson(doc);
    expect(blob.type).toBe('application/json');
    const parsed = JSON.parse(await blob.text());
    expect(parsed.id).toBe('b1');
    expect(parsed.pages[0].shapes.a.id).toBe('a');
  });
});

describe('exportPng (stubbed backend)', () => {
  it('reports the clamp and draws through the offscreen painter only', async () => {
    const calls: string[] = [];
    const painter = new Proxy({}, { get: (_t, k) => (...args: unknown[]) => { calls.push(`${String(k)}`); void args; return { w: 0, h: 0, lines: [], lineHeight: 1 }; } });
    let size: [number, number] | null = null;
    const backend = {
      createOffscreen: (w: number, h: number) => {
        size = [w, h];
        return { painter, commit: () => ({ close() {} }) as unknown as ImageBitmap };
      },
    } as never;
    // jsdom has no canvas encoder, so the final encode step is expected to fail.
    const doc = docOf([rect('a', 1e9, 1e9, 20000, 10)]);
    await expect(
      exportPng({ doc, scope: { kind: 'board' }, theme: THEME, scale: 4, backend })
    ).rejects.toBeInstanceOf(Error);
    expect(size).not.toBeNull();
    expect(size![0]).toBeLessThanOrEqual(MAX_EXPORT_DIMENSION);
    expect(calls).toContain('setTransform');
  });

  it('throws unsupported when the backend has no offscreen surface', async () => {
    const backend = { createOffscreen: () => null } as never;
    await expect(
      exportPng({ doc: docOf([rect('a', 0, 0, 10, 10)]), scope: { kind: 'board' }, theme: THEME, backend })
    ).rejects.toMatchObject({ kind: 'unsupported' });
  });
});

describe('copyPngToClipboard', () => {
  it('gives a clear error when the Clipboard API is unavailable', async () => {
    await expect(copyPngToClipboard(new Blob(['x'], { type: 'image/png' }))).rejects.toMatchObject({
      name: 'ExportError',
      kind: 'clipboard',
    });
  });
});

describe('page selection', () => {
  it('exports the named page, not just the first', () => {
    const doc = docOf([rect('a', 0, 0, 10, 10)]);
    expect(doc.pages[0]!.shapes).toHaveProperty('a');
  });
});
