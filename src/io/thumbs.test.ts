import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  pageContentBounds,
  fitContent,
  emptyFit,
  makeThumbView,
  shapeDeviceTransform,
  planThumbShapes,
  shouldRegenerate,
  renderThumbnailDetailed,
  queueThumbnail,
  THUMB_PALETTES,
  THUMB_MAX_SHAPES,
  type ThumbOpts,
  type ThumbSurface,
} from './thumbs';
import { registerShapeUtil, type ShapeUtil } from '@/render/shapes';
import type { Doc, GeoShape, Page, Rect, Shape } from '@/core/types';
import type { Painter } from '@/render/backends/types';

// ---------------------------------------------------------------------------
// A stub geo util: rotation-aware bounds (as the real one is) and a draw log,
// so shape ordering and selection can be observed without a canvas.
// ---------------------------------------------------------------------------

function rotatedAabb(s: Rect & { rotation: number }): Rect {
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;
  const hw = s.w / 2;
  const hh = s.h / 2;
  const c = Math.abs(Math.cos(s.rotation));
  const sn = Math.abs(Math.sin(s.rotation));
  const ex = c * hw + sn * hh;
  const ey = sn * hw + c * hh;
  return { x: cx - ex, y: cy - ey, w: ex * 2, h: ey * 2 };
}

const drawLog: string[] = [];

registerShapeUtil({
  type: 'geo',
  bounds: (s: GeoShape) => rotatedAabb(s),
  draw: (s: GeoShape) => {
    drawLog.push(s.id);
  },
} as unknown as ShapeUtil<GeoShape>);

beforeEach(() => {
  drawLog.length = 0;
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function rect(id: string, x: number, y: number, w: number, h: number, extra: Partial<Shape> = {}): Shape {
  return {
    id,
    type: 'geo',
    geo: 'rect',
    parent: null,
    index: id,
    x,
    y,
    w,
    h,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    style: {
      stroke: 't:ink',
      fill: 't:transparent',
      fillStyle: 'none',
      strokeWidth: 'm',
      dash: 'solid',
      sketchiness: 0,
    },
    label: {
      text: '',
      font: 'sans',
      fontSize: 16,
      bold: false,
      italic: false,
      align: 'center',
      valign: 'middle',
      color: 't:ink',
    },
    ...extra,
  } as Shape;
}

function makePage(shapes: Shape[]): Page {
  const record: Record<string, Shape> = {};
  for (const s of shapes) record[s.id] = s;
  return {
    id: 'p1',
    name: 'Page 1',
    shapes: record,
    camera: { cx: 0, cy: 0, mantissa: 1, decade: 0 },
    background: { kind: 'none', step: 20, contrast: 0 },
  };
}

function makeDoc(id: string, shapes: Shape[], modifiedAt = 1000): Doc {
  return {
    version: 1,
    id,
    title: 'Board',
    pages: [makePage(shapes)],
    assets: [],
    createdAt: 0,
    modifiedAt,
  };
}

/** Painter that records setTransform calls and ignores everything else. */
function recordingPainter(transforms: number[][]): Painter {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        if (prop === 'setTransform') {
          return (tx: number, ty: number, r: number, s: number) => {
            transforms.push([tx, ty, r, s]);
          };
        }
        if (prop === 'measureText') return () => ({ w: 0, h: 0, lines: [], lineHeight: 0 });
        return () => undefined;
      },
    },
  ) as unknown as Painter;
}

function fakeSurface(transforms: number[][], encodedTypes: string[] = [], webpSupported = true): ThumbSurface {
  return {
    painter: recordingPainter(transforms),
    encode: async (type) => {
      encodedTypes.push(type);
      const actual = type === 'image/webp' && !webpSupported ? 'image/png' : type;
      return new Blob(['px'], { type: actual });
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

// ---------------------------------------------------------------------------
// Content bounds
// ---------------------------------------------------------------------------

describe('pageContentBounds', () => {
  it('is null for an empty board and for a board of only hidden shapes', () => {
    expect(pageContentBounds([])).toBeNull();
    expect(pageContentBounds([rect('a', 0, 0, 10, 10, { hidden: true })])).toBeNull();
  });

  it('unions shapes far from the origin without losing precision', () => {
    const b = pageContentBounds([
      rect('a', 1e9, 1e9, 100, 50),
      rect('b', 1e9 + 300, 1e9 + 20, 40, 10),
    ]);
    expect(b).toEqual({ x: 1e9, y: 1e9, w: 340, h: 50 });
  });

  it('excludes hidden shapes from the union', () => {
    const b = pageContentBounds([rect('a', 0, 0, 10, 10), rect('far', 1e6, 1e6, 5, 5, { hidden: true })]);
    expect(b).toEqual({ x: 0, y: 0, w: 10, h: 10 });
  });

  it('uses rotated bounds (a 100x10 bar turned 90 degrees about its centre)', () => {
    const b = pageContentBounds([rect('r', 0, 0, 100, 10, { rotation: Math.PI / 2 })]);
    expect(b).not.toBeNull();
    expect(b!.x).toBeCloseTo(45, 9);
    expect(b!.y).toBeCloseTo(-45, 9);
    expect(b!.w).toBeCloseTo(10, 9);
    expect(b!.h).toBeCloseTo(100, 9);
  });
});

// ---------------------------------------------------------------------------
// Fit maths
// ---------------------------------------------------------------------------

describe('fitContent', () => {
  it('scales exactly when the content matches the frame with no padding', () => {
    const f = fitContent({ x: 0, y: 0, w: 480, h: 300 }, 480, 300, 0);
    expect(f.scale).toBeCloseTo(1, 12);
    expect(f.originX).toBeCloseTo(0, 9);
    expect(f.originY).toBeCloseTo(0, 9);
  });

  it('fits a wide strip by its width (16:10 frame, 16px padding)', () => {
    // avail 448 x 268. 1000 wide -> 0.448; 100 tall would allow 2.68, so width binds.
    const f = fitContent({ x: 0, y: 0, w: 1000, h: 100 }, 480, 300, 16);
    expect(f.scale).toBeCloseTo(0.448, 12);
    // Content centre (500, 50) lands on the frame centre (240, 150).
    expect((500 - f.originX) * f.scale).toBeCloseTo(240, 9);
    expect((50 - f.originY) * f.scale).toBeCloseTo(150, 9);
  });

  it('fits a tall column by its height', () => {
    // avail 448 x 268. 1000 tall -> 0.268; width allows 4.48, so height binds.
    const f = fitContent({ x: 0, y: 0, w: 100, h: 1000 }, 480, 300, 16);
    expect(f.scale).toBeCloseTo(0.268, 12);
  });

  it('fits a square by the shorter frame side', () => {
    // avail 448 x 268. Square 300 -> min(1.4933, 0.8933) = 0.8933.
    const f = fitContent({ x: 0, y: 0, w: 300, h: 300 }, 480, 300, 16);
    expect(f.scale).toBeCloseTo(268 / 300, 12);
  });

  it('does not zoom in past the maximum fit scale', () => {
    const f = fitContent({ x: 10, y: 10, w: 1, h: 1 }, 480, 300, 16, 4);
    expect(f.scale).toBe(4);
  });

  it('centres content a billion units from the origin exactly', () => {
    const content = { x: 1e9, y: -1e9, w: 100, h: 100 };
    const f = fitContent(content, 480, 300, 0);
    expect(f.scale).toBe(3);
    // Centre (1e9+50, -1e9+50) must land at (240, 150).
    expect((1e9 + 50 - f.originX) * f.scale).toBeCloseTo(240, 6);
    expect((-1e9 + 50 - f.originY) * f.scale).toBeCloseTo(150, 6);
  });

  it('falls back to scale 1 centred on a zero-size point', () => {
    const f = fitContent({ x: 7, y: 9, w: 0, h: 0 }, 480, 300, 16);
    expect(f.scale).toBe(1);
    expect(f.originX).toBeCloseTo(7 - 240, 9);
    expect(f.originY).toBeCloseTo(9 - 150, 9);
  });

  it('emptyFit puts the world origin at the frame centre at 1 px per unit', () => {
    expect(emptyFit(480, 300)).toEqual({ scale: 1, originX: -240, originY: -150 });
  });
});

describe('makeThumbView', () => {
  it('reports device-pixel size and folds dpr into scale', () => {
    const v = makeThumbView({ scale: 2, originX: 5, originY: 6 }, 480, 300, 2);
    expect(v.dw).toBe(960);
    expect(v.dh).toBe(600);
    expect(v.scale).toBe(4);
    expect(v.dpr).toBe(2);
    expect(v.visible.w).toBe(240);
    expect(v.visible.h).toBe(150);
  });
});

describe('shapeDeviceTransform', () => {
  it('reduces against the origin in float64 (no billion-scale numbers reach the painter)', () => {
    const view = { originX: 1e9 - 30, originY: 1e9 - 30, scale: 3 };
    const t = shapeDeviceTransform({ x: 1e9, y: 1e9, w: 10, h: 10, rotation: 0 }, view);
    expect(t.tx).toBe(90);
    expect(t.ty).toBe(90);
    expect(t.scale).toBe(3);
  });

  it('rotates about the box centre, not the local origin', () => {
    // A 10x10 box at (0,0) rotated 90 degrees keeps its centre at (5,5).
    const view = { originX: 0, originY: 0, scale: 1 };
    const t = shapeDeviceTransform({ x: 0, y: 0, w: 10, h: 10, rotation: Math.PI / 2 }, view);
    // Painter maps local (5,5) to device (tx + R*(5,5)); that must equal the centre (5,5).
    const cos = Math.cos(t.rotation);
    const sin = Math.sin(t.rotation);
    const lx = 5;
    const ly = 5;
    const dx = t.tx + t.scale * (cos * lx - sin * ly);
    const dy = t.ty + t.scale * (sin * lx + cos * ly);
    expect(dx).toBeCloseTo(5, 9);
    expect(dy).toBeCloseTo(5, 9);
  });
});

// ---------------------------------------------------------------------------
// Plan: LOD, ceiling, z-order
// ---------------------------------------------------------------------------

describe('planThumbShapes', () => {
  it('drops shapes under the minimum on-screen size', () => {
    // At 0.1 px per unit, a 1-unit shape is 0.1 px (dropped); a 40-unit shape is 4 px (kept).
    const view = makeThumbView({ scale: 0.1, originX: 0, originY: 0 }, 480, 300, 1);
    const plan = planThumbShapes(
      [rect('small', 10, 10, 1, 1), rect('big', 10, 10, 40, 40)],
      view,
    );
    expect(plan.shapes.map((s) => s.id)).toEqual(['big']);
    expect(plan.stats.tiny).toBe(1);
  });

  it('excludes hidden shapes and groups', () => {
    const view = makeThumbView({ scale: 1, originX: 0, originY: 0 }, 480, 300, 1);
    const group = { ...rect('g', 0, 0, 50, 50), type: 'group' } as unknown as Shape;
    const plan = planThumbShapes(
      [rect('h', 0, 0, 20, 20, { hidden: true }), rect('v', 0, 0, 20, 20), group],
      view,
    );
    expect(plan.shapes.map((s) => s.id)).toEqual(['v']);
    expect(plan.stats.hidden).toBe(1);
  });

  it('culls shapes outside the visible world rect', () => {
    const view = makeThumbView({ scale: 1, originX: 0, originY: 0 }, 480, 300, 1);
    const plan = planThumbShapes([rect('in', 10, 10, 20, 20), rect('out', 5000, 5000, 20, 20)], view);
    expect(plan.shapes.map((s) => s.id)).toEqual(['in']);
    expect(plan.stats.offscreen).toBe(1);
  });

  it('applies the ceiling to a large synthetic board, keeping the most significant shapes', () => {
    // 500 large shapes (40 units -> 40 px) and 19,500 specks (1 unit -> 1 px).
    const shapes: Shape[] = [];
    for (let i = 0; i < 19500; i++) {
      shapes.push(rect(`t${i}`, (i % 200) * 4, Math.floor(i / 200) * 4, 1, 1, { index: `a${String(i).padStart(6, '0')}` }));
    }
    for (let i = 0; i < 500; i++) {
      shapes.push(rect(`b${i}`, 1000 + (i % 25) * 50, 1000 + Math.floor(i / 25) * 50, 40, 40, { index: `z${i}` }));
    }
    const view = makeThumbView({ scale: 1, originX: 0, originY: 0 }, 3000, 3000, 1);
    const plan = planThumbShapes(shapes, view, { maxShapes: THUMB_MAX_SHAPES });

    expect(plan.stats.total).toBe(20000);
    expect(plan.shapes.length).toBe(THUMB_MAX_SHAPES);
    expect(plan.stats.drawn).toBe(THUMB_MAX_SHAPES);
    expect(plan.stats.ceiling).toBe(20000 - THUMB_MAX_SHAPES);
    // Every large shape survived; the ceiling only trimmed specks.
    const kept = new Set(plan.shapes.map((s) => s.id));
    for (let i = 0; i < 500; i++) expect(kept.has(`b${i}`)).toBe(true);
  });

  it('draws the kept shapes in ascending z-order', () => {
    const view = makeThumbView({ scale: 1, originX: 0, originY: 0 }, 480, 300, 1);
    const plan = planThumbShapes(
      [rect('c', 0, 0, 10, 10, { index: 'c' }), rect('a', 0, 0, 10, 10, { index: 'a' }), rect('b', 0, 0, 10, 10, { index: 'b' })],
      view,
    );
    expect(plan.shapes.map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });

  it('does not mutate its input and is deterministic', () => {
    const view = makeThumbView({ scale: 1, originX: 0, originY: 0 }, 480, 300, 1);
    const input = [rect('x', 0, 0, 10, 10, { index: 'b' }), rect('y', 0, 0, 10, 10, { index: 'a' })];
    const before = JSON.stringify(input);
    const p1 = planThumbShapes(input, view);
    const p2 = planThumbShapes(input, view);
    expect(JSON.stringify(input)).toBe(before);
    expect(p1.shapes.map((s) => s.id)).toEqual(p2.shapes.map((s) => s.id));
  });
});

// ---------------------------------------------------------------------------
// shouldRegenerate
// ---------------------------------------------------------------------------

describe('shouldRegenerate', () => {
  it('regenerates when there is no thumbnail at all', () => {
    expect(shouldRegenerate({ modifiedAt: 500, thumb: null }, { modifiedAt: 500 })).toBe(true);
  });

  it('does not regenerate when the board is unchanged since the thumbnail was written', () => {
    expect(shouldRegenerate({ modifiedAt: 500, thumb: 't.webp', thumbAt: 700 }, { modifiedAt: 500 })).toBe(false);
  });

  it('regenerates when the board changed after the thumbnail was written', () => {
    expect(shouldRegenerate({ modifiedAt: 500, thumb: 't.webp', thumbAt: 700 }, { modifiedAt: 800 })).toBe(true);
  });

  it('falls back to the index modifiedAt when the write time is unknown', () => {
    expect(shouldRegenerate({ modifiedAt: 500, thumb: 't.webp' }, { modifiedAt: 500 })).toBe(false);
    expect(shouldRegenerate({ modifiedAt: 500, thumb: 't.webp', thumbAt: null }, { modifiedAt: 501 })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// renderThumbnailDetailed (with an injected surface: no canvas needed)
// ---------------------------------------------------------------------------

describe('renderThumbnailDetailed', () => {
  const baseOpts = (extra: ThumbOpts = {}): ThumbOpts => ({ width: 480, height: 300, dpr: 1, ...extra });

  it('renders an empty board to an image instead of throwing', async () => {
    const transforms: number[][] = [];
    const encoded: string[] = [];
    const doc = makeDoc('empty', []);
    const res = await renderThumbnailDetailed(
      doc,
      baseOpts({ surface: () => fakeSurface(transforms, encoded) }),
    );
    expect(res.stats.empty).toBe(true);
    expect(res.stats.drawn).toBe(0);
    expect(res.format).toBe('webp');
    expect(res.blob.type).toBe('image/webp');
    expect(drawLog).toEqual([]);
  });

  it('reports png when webp encoding is not supported', async () => {
    const encoded: string[] = [];
    const res = await renderThumbnailDetailed(
      makeDoc('nowebp', [rect('a', 0, 0, 50, 50)]),
      baseOpts({ surface: () => fakeSurface([], encoded, false) }),
    );
    expect(res.format).toBe('png');
    expect(res.blob.type).toBe('image/png');
    expect(encoded[0]).toBe('image/webp');
  });

  it('draws the content and not the origin for a board far from zero', async () => {
    const transforms: number[][] = [];
    const shapes: Shape[] = [];
    for (let i = 0; i < 40; i++) {
      shapes.push(rect(`s${i}`, 1e9 + (i % 8) * 40, 1e9 + Math.floor(i / 8) * 40, 20, 20, { index: `i${i}` }));
    }
    await renderThumbnailDetailed(makeDoc('far', shapes), baseOpts({ surface: () => fakeSurface(transforms) }));
    expect(drawLog.length).toBe(40);
    // Every shape transform must land inside the 480x300 frame, not near 1e9.
    const shapeTransforms = transforms.filter((t) => t[3] !== 1 || t[0] !== 0 || t[1] !== 0);
    for (const [tx, ty] of shapeTransforms) {
      expect(Math.abs(tx!)).toBeLessThan(1000);
      expect(Math.abs(ty!)).toBeLessThan(1000);
    }
  });

  it('yields between batches and never before the first', async () => {
    const shapes: Shape[] = [];
    for (let i = 0; i < 1000; i++) {
      shapes.push(rect(`s${i}`, (i % 40) * 40, Math.floor(i / 40) * 40, 20, 20, { index: `i${String(i).padStart(5, '0')}` }));
    }
    const yieldNow = vi.fn(async () => {});
    const res = await renderThumbnailDetailed(
      makeDoc('yield', shapes),
      baseOpts({ batchSize: 100, scheduler: { yieldNow }, surface: () => fakeSurface([]) }),
    );
    expect(res.stats.drawn).toBe(1000);
    expect(res.stats.batches).toBe(10);
    expect(yieldNow).toHaveBeenCalledTimes(9);
    expect(drawLog.length).toBe(1000);
  });

  it('caps the shapes drawn at the configured ceiling', async () => {
    const shapes: Shape[] = [];
    for (let i = 0; i < 1000; i++) {
      shapes.push(rect(`s${i}`, (i % 40) * 40, Math.floor(i / 40) * 40, 20, 20, { index: `i${String(i).padStart(5, '0')}` }));
    }
    const res = await renderThumbnailDetailed(
      makeDoc('cap', shapes),
      baseOpts({ maxShapes: 300, surface: () => fakeSurface([]) }),
    );
    expect(res.stats.drawn).toBe(300);
    expect(res.stats.ceiling).toBe(700);
    expect(drawLog.length).toBe(300);
  });

  it('never mutates the doc', async () => {
    const doc = makeDoc('pure', [rect('a', 0, 0, 50, 50), rect('b', 100, 100, 50, 50, { hidden: true })]);
    const before = JSON.stringify(doc);
    await renderThumbnailDetailed(doc, baseOpts({ surface: () => fakeSurface([]) }));
    expect(JSON.stringify(doc)).toBe(before);
  });

  it('resolves tokens for the requested theme without the DOM', () => {
    expect(THUMB_PALETTES.light['--t-surface']).toBe('#ffffff');
    expect(THUMB_PALETTES.dark['--t-surface']).toBe('#1b1b20');
    expect(THUMB_PALETTES.light['--t-accent1']).toBe('#2f6fed');
    expect(THUMB_PALETTES.dark['--t-accent1']).toBe('#6d9bff');
  });

  it('rejects when no surface is available', async () => {
    await expect(renderThumbnailDetailed(makeDoc('nos', []), baseOpts({ surface: () => null }))).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// queueThumbnail
// ---------------------------------------------------------------------------

describe('queueThumbnail', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('de-duplicates: the same board queued twice while rendering renders once', async () => {
    const d = deferred<Blob>();
    const render = vi.fn(() => d.promise);
    const writeThumb = vi.fn(async () => {});
    const fs = { writeThumb };
    const doc = makeDoc('dedupe-1', []);

    const p1 = queueThumbnail(fs, doc, { render });
    const p2 = queueThumbnail(fs, doc, { render });
    await tick();
    expect(render).toHaveBeenCalledTimes(1);

    d.resolve(new Blob(['x'], { type: 'image/webp' }));
    await Promise.all([p1, p2]);
    expect(render).toHaveBeenCalledTimes(1);
    expect(writeThumb).toHaveBeenCalledTimes(1);
    expect(writeThumb).toHaveBeenCalledWith('dedupe-1', expect.any(Blob));
  });

  it('serialises: never more than one thumbnail renders at a time', async () => {
    let active = 0;
    let maxActive = 0;
    const render = vi.fn(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await tick();
      active--;
      return new Blob(['x'], { type: 'image/webp' });
    });
    const fs = { writeThumb: vi.fn(async () => {}) };
    await Promise.all([
      queueThumbnail(fs, makeDoc('ser-1', []), { render }),
      queueThumbnail(fs, makeDoc('ser-2', []), { render }),
      queueThumbnail(fs, makeDoc('ser-3', []), { render }),
    ]);
    expect(render).toHaveBeenCalledTimes(3);
    expect(maxActive).toBe(1);
    expect(fs.writeThumb).toHaveBeenCalledTimes(3);
  });

  it('swallows a rejecting writeThumb and resolves', async () => {
    const render = vi.fn(async () => new Blob(['x'], { type: 'image/webp' }));
    const fs = { writeThumb: vi.fn(async () => Promise.reject(new Error('disk full'))) };
    await expect(queueThumbnail(fs, makeDoc('swallow-write', []), { render })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('swallows a rejecting render and resolves', async () => {
    const render = vi.fn(async () => {
      throw new Error('no canvas');
    });
    const fs = { writeThumb: vi.fn(async () => {}) };
    await expect(queueThumbnail(fs, makeDoc('swallow-render', []), { render })).resolves.toBeUndefined();
    expect(fs.writeThumb).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('renders again on a later request once the earlier one has finished', async () => {
    const render = vi.fn(async () => new Blob(['x'], { type: 'image/webp' }));
    const fs = { writeThumb: vi.fn(async () => {}) };
    const doc = makeDoc('again', []);
    await queueThumbnail(fs, doc, { render });
    await queueThumbnail(fs, doc, { render });
    expect(render).toHaveBeenCalledTimes(2);
  });
});
