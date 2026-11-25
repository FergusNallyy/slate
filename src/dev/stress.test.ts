import { describe, expect, it, vi } from 'vitest';
import { createEmptyDoc, createStore, type Store } from '@/core/store';
import type { Camera, Shape, ShapeId } from '@/core/types';
import { scaleOf } from '@/core/camera';
import { isValidIndex } from '@/core/ids';
import type { Editor } from '@/editor';
import {
  allocateMix,
  buildCameraPath,
  type BenchmarkOptions,
  type BenchmarkResult,
  clearStress,
  formatReport,
  generateShapes,
  insertStress,
  runBenchmark,
  summarizeFrames,
  FRAME_BUDGET_MS,
  STRESS_KINDS,
  type StressSpec,
} from './stress';

const FAR = 1e9;

function freshStore(): Store {
  return createStore(createEmptyDoc('stress-test'));
}

/** Just enough Editor for runBenchmark: store, viewport, camera setter, render stats. */
function fakeEditor(store: Store): Editor {
  return {
    store,
    vw: 800,
    vh: 600,
    setCamera: (c: Camera) => store.setCamera(c),
    renderer: { stats: { frameMs: 2 } },
  } as unknown as Editor;
}

function countTypes(shapes: readonly { type: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of shapes) out[s.type] = (out[s.type] ?? 0) + 1;
  return out;
}

describe('allocateMix', () => {
  it('splits evenly when no mix is given', () => {
    expect(allocateMix(500, undefined)).toEqual({ geo: 100, draw: 100, text: 100, note: 100, arrow: 100 });
  });

  it('apportions exactly, summing to the requested count', () => {
    const counts = allocateMix(10, undefined);
    const total = STRESS_KINDS.reduce((a, k) => a + counts[k], 0);
    expect(total).toBe(10);
    for (const k of STRESS_KINDS) expect([2, 3]).toContain(counts[k]);
  });

  it('gives weight 0 to kinds left out of a provided mix', () => {
    expect(allocateMix(100, { geo: 3, text: 1 })).toEqual({ geo: 75, draw: 0, text: 25, note: 0, arrow: 0 });
  });

  it('rejects a mix with no positive weight', () => {
    expect(() => allocateMix(10, { geo: 0 })).toThrow(RangeError);
  });
});

describe('generateShapes', () => {
  it('produces the requested count in the requested mix', () => {
    const { shapes, counts } = generateShapes({ count: 1000, mix: { geo: 1, draw: 1, text: 1, note: 1, arrow: 1 } });
    expect(shapes).toHaveLength(1000);
    expect(countTypes(shapes)).toEqual({ geo: 200, draw: 200, text: 200, note: 200, arrow: 200 });
    expect(counts).toEqual({ geo: 200, draw: 200, text: 200, note: 200, arrow: 200 });
  });

  it('only produces kinds that have weight', () => {
    const { shapes } = generateShapes({ count: 100, mix: { geo: 3, text: 1 } });
    expect(countTypes(shapes)).toEqual({ geo: 75, text: 25 });
  });

  it('is deterministic for a given seed', () => {
    const spec: StressSpec = { count: 200, layout: 'scatter', radius: 5000, seed: 42 };
    expect(generateShapes(spec)).toEqual(generateShapes(spec));
    expect(generateShapes({ ...spec, seed: 43 }).shapes[0]).not.toEqual(generateShapes(spec).shapes[0]);
  });

  it('lays a grid out on the spacing from the origin', () => {
    const { shapes } = generateShapes({ count: 9, spacing: 200 });
    // 9 shapes -> 3 columns. Index 4 is column 1, row 1.
    expect(shapes[0]).toMatchObject({ x: 0, y: 0 });
    expect(shapes[4]).toMatchObject({ x: 200, y: 200 });
    expect(shapes[8]).toMatchObject({ x: 400, y: 400 });
  });

  it('places a grid exactly around 1e9 when given that origin', () => {
    const { shapes, bounds } = generateShapes({ count: 9, origin: { x: FAR, y: FAR }, spacing: 200 });
    expect(shapes[0]).toMatchObject({ x: FAR, y: FAR });
    expect(shapes[4]).toMatchObject({ x: FAR + 200, y: FAR + 200 });
    expect(bounds.x).toBe(FAR);
    expect(bounds.y).toBe(FAR);
  });

  it('keeps a cluster inside its disk around the origin, including near 1e9', () => {
    const radius = 500;
    const { shapes } = generateShapes({
      count: 300,
      layout: 'cluster',
      origin: { x: FAR, y: FAR },
      radius,
    });
    for (const s of shapes) {
      const dx = s.x! - FAR;
      const dy = s.y! - FAR;
      expect(Math.hypot(dx, dy)).toBeLessThanOrEqual(radius + 1e-3);
    }
  });

  it('keeps a scatter inside its square around the origin, including near 1e9', () => {
    const radius = 5000;
    const { shapes } = generateShapes({
      count: 300,
      layout: 'scatter',
      origin: { x: FAR, y: FAR },
      radius,
    });
    for (const s of shapes) {
      expect(Math.abs(s.x! - FAR)).toBeLessThanOrEqual(radius + 1e-3);
      expect(Math.abs(s.y! - FAR)).toBeLessThanOrEqual(radius + 1e-3);
    }
  });

  it('returns bounds that enclose every shape, for every layout', () => {
    for (const layout of ['grid', 'cluster', 'scatter'] as const) {
      const { shapes, bounds } = generateShapes({ count: 150, layout, origin: { x: FAR, y: -FAR }, radius: 3000 });
      for (const s of shapes) {
        expect(s.x!).toBeGreaterThanOrEqual(bounds.x - 1e-6);
        expect(s.y!).toBeGreaterThanOrEqual(bounds.y - 1e-6);
        expect(s.x! + s.w!).toBeLessThanOrEqual(bounds.x + bounds.w + 1e-6);
        expect(s.y! + s.h!).toBeLessThanOrEqual(bounds.y + bounds.h + 1e-6);
      }
    }
  });

  it('rejects a negative or fractional count', () => {
    expect(() => generateShapes({ count: -1 })).toThrow(RangeError);
    expect(() => generateShapes({ count: 1.5 })).toThrow(RangeError);
  });
});

describe('insertStress', () => {
  it('adds shapes the store accepts, with the requested types', () => {
    const store = freshStore();
    const run = insertStress(store, { count: 200, mix: { geo: 1, draw: 1, text: 1, note: 1, arrow: 1 } });
    expect(run.ids).toHaveLength(200);
    expect(store.index.size).toBe(200);

    const types = run.ids.map((id) => store.get(id)?.type);
    expect(types.filter((t) => t === 'geo')).toHaveLength(40);
    expect(types.filter((t) => t === 'arrow')).toHaveLength(40);

    for (const id of run.ids) {
      const s = store.expect(id);
      expect(Number.isFinite(s.x) && Number.isFinite(s.y) && s.w > 0 && s.h > 0).toBe(true);
    }
    const draw = run.ids.map((id) => store.expect(id)).find((s): s is Extract<Shape, { type: 'draw' }> => s.type === 'draw');
    expect(draw?.points.length).toBeGreaterThanOrEqual(2);
  });

  it('notifies the store exactly once, however many shapes it adds', () => {
    const store = freshStore();
    const listener = vi.fn();
    store.subscribe(listener);
    const versionBefore = store.version;

    insertStress(store, { count: 2000 });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.version).toBe(versionBefore + 1);
  });

  it('appends above existing shapes, keeping z-order', () => {
    const store = freshStore();
    const user = store.transact('user', (tx) => tx.add({ type: 'geo' }));
    const run = insertStress(store, { count: 5 });
    const ordered = store.ordered().map((s) => s.id);
    expect(ordered[0]).toBe(user.id);
    expect(ordered.slice(1)).toEqual(run.ids);
  });

  it('keeps fractional indices short even at scale', () => {
    const store = freshStore();
    insertStress(store, { count: 2000 });
    const longest = store.ordered().reduce((m, s) => Math.max(m, s.index.length), 0);
    expect(longest).toBeLessThanOrEqual(8);
    expect(store.ordered().every((s) => isValidIndex(s.index))).toBe(true);
  });

  it('lands far-from-origin shapes where the spatial index can find them', () => {
    const store = freshStore();
    insertStress(store, { count: 9, origin: { x: FAR, y: FAR }, spacing: 200 });
    const hits = store.index.query({ x: FAR - 10, y: FAR - 10, w: 20, h: 20 }, []);
    expect(hits.length).toBeGreaterThan(0);
  });
});

describe('clearStress', () => {
  it('removes exactly the generated shapes and nothing else', () => {
    const store = freshStore();
    const user = store.transact('user', (tx) => tx.add({ type: 'text' }));
    insertStress(store, { count: 50 });
    expect(store.index.size).toBe(51);

    expect(clearStress(store)).toBe(50);

    expect(Object.keys(store.page.shapes)).toEqual([user.id]);
    expect(clearStress(store)).toBe(0);
  });

  it('removes everything in one transaction', () => {
    const store = freshStore();
    insertStress(store, { count: 300 });
    const listener = vi.fn();
    store.subscribe(listener);

    clearStress(store);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.index.size).toBe(0);
  });

  it('keeps a user shape parented under a stress shape, lifted to the page root', () => {
    const store = freshStore();
    const run = insertStress(store, { count: 3 });
    const parent = run.ids[0] as ShapeId;
    const child = store.transact('child', (tx) => tx.add({ type: 'geo', parent, x: 5000, y: 5000 }));

    clearStress(store);

    expect(store.get(child.id)).toBeDefined();
    expect(store.get(child.id)?.parent).toBeNull();
    expect(store.index.size).toBe(1);
  });

  it('skips stress shapes the user has already deleted', () => {
    const store = freshStore();
    const run = insertStress(store, { count: 10 });
    store.transact('delete one', (tx) => tx.remove(run.ids[0] as ShapeId));

    expect(clearStress(store)).toBe(9);
    expect(store.index.size).toBe(0);
  });
});

describe('summarizeFrames', () => {
  it('computes nearest-rank percentiles over 1..100', () => {
    const series = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(summarizeFrames(series)).toEqual({ samples: 100, p50: 50, p95: 95, worst: 100, mean: 50.5 });
  });

  it('does not depend on input order', () => {
    expect(summarizeFrames([5, 1, 3])).toEqual({ samples: 3, p50: 3, p95: 5, worst: 5, mean: 3 });
  });

  it('returns zeros for an empty series', () => {
    expect(summarizeFrames([])).toEqual({ samples: 0, p50: 0, p95: 0, worst: 0, mean: 0 });
  });

  it('reports a single sample as every statistic', () => {
    expect(summarizeFrames([16.5])).toEqual({ samples: 1, p50: 16.5, p95: 16.5, worst: 16.5, mean: 16.5 });
  });
});

describe('buildCameraPath', () => {
  const bounds = { x: FAR, y: FAR, w: 4000, h: 3000 };

  it('produces one camera per frame, all finite', () => {
    const path = buildCameraPath(bounds, 800, 600, 240);
    expect(path).toHaveLength(240);
    for (const c of path) expect(Number.isFinite(c.cx) && Number.isFinite(c.cy)).toBe(true);
  });

  it('pans across the content, then zooms in 4x and back out', () => {
    const path = buildCameraPath(bounds, 800, 600, 100);
    const start = path[0] as Camera;
    const end = path[39] as Camera;
    expect(start.cx).toBe(FAR);
    expect(end.cx).toBe(FAR + 4000);

    const scales = path.map((c) => scaleOf(c));
    const peak = Math.max(...scales);
    expect(peak / scaleOf(end)).toBeCloseTo(4, 6);
    expect(scaleOf(path[path.length - 1] as Camera)).toBeCloseTo(scaleOf(end), 6);
  });
});

/**
 * Runs the benchmark against a fake frame scheduler. Callback c arrives at the
 * cumulative time of series[0..c-1], so the intervals the harness measures are
 * exactly `series`. The scheduler is synchronous, so the returned promise has
 * already settled by the time this function returns.
 */
async function runDriven(
  editor: Editor,
  spec: StressSpec,
  series: number[],
  opts: Partial<BenchmarkOptions> = {}
): Promise<BenchmarkResult> {
  const queue: ((t: number) => void)[] = [];
  const pending = runBenchmark(editor, spec, {
    frames: series.length,
    warmupFrames: 0,
    now: () => 0,
    ...opts,
    requestFrame: (cb) => {
      queue.push(cb);
    },
  });
  let t = 0;
  let c = 0;
  while (queue.length > 0) {
    const cb = queue.shift() as (t: number) => void;
    cb(t);
    t += series[c] ?? 0;
    c++;
  }
  return pending;
}

const RAMP = Array.from({ length: 100 }, (_, i) => i + 1);

describe('runBenchmark', () => {
  it('computes p50 / p95 / worst from an injected frame-time series', async () => {
    const store = freshStore();
    const r = await runDriven(fakeEditor(store), { count: 20 }, RAMP);

    expect(r.frameMs.samples).toBe(100);
    expect(r.frameMs.p50).toBe(50);
    expect(r.frameMs.p95).toBe(95);
    expect(r.frameMs.worst).toBe(100);
    expect(r.sustainedFps).toBeCloseTo(1000 / 50.5, 6);
    expect(r.overBudget).toBe(82); // intervals 19..100 exceed the 18.2 ms budget
    expect(r.budgetMs).toBeCloseTo(FRAME_BUDGET_MS, 9);
    expect(r.meetsTarget).toBe(false);
    expect(r.inserted).toBe(20);
    expect(r.totalOnPage).toBe(20);
    expect(r.renderMs.p50).toBe(2);
    expect(r.aborted).toBe(false);
    expect(store.index.size).toBe(0); // shapes cleared by default
  });

  it('discards warm-up frames before taking statistics', async () => {
    const r = await runDriven(fakeEditor(freshStore()), { count: 5 }, RAMP, { warmupFrames: 5 });
    expect(r.frameMs.samples).toBe(95);
    expect(r.frameMs.p50).toBe(53); // values 6..100
  });

  it('keeps the shapes when asked to', async () => {
    const store = freshStore();
    await runDriven(fakeEditor(store), { count: 30 }, Array(20).fill(16), { keepShapes: true });
    expect(store.index.size).toBe(30);
  });

  it('aborts on the wall-clock guard and reports it', async () => {
    const store = freshStore();
    let nowVal = 0;
    const r = await runDriven(fakeEditor(store), { count: 10 }, Array(50).fill(16), {
      maxWallMs: 2500,
      now: () => {
        nowVal += 1000;
        return nowVal;
      },
    });
    expect(r.aborted).toBe(true);
    expect(r.meetsTarget).toBe(false);
    expect(store.index.size).toBe(0);
  });

  it('reports PASS when p95 is inside the 55 fps budget', async () => {
    const r = await runDriven(fakeEditor(freshStore()), { count: 10 }, Array(30).fill(16));
    expect(r.meetsTarget).toBe(true);
    expect(r.sustainedFps).toBeCloseTo(62.5, 6);
  });
});

describe('formatReport', () => {
  it('produces pasteable markdown with the headline numbers', async () => {
    const r = await runDriven(fakeEditor(freshStore()), { count: 10 }, Array(30).fill(16));
    const text = formatReport(r);
    expect(text).toContain('| Frame interval | 16.00 ms | 16.00 ms | 16.00 ms | 16.00 ms |');
    expect(text).toContain('Sustained: 62.5 fps');
    expect(text).toContain('-> PASS');
  });
});
