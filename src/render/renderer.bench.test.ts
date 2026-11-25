/**
 * Node micro-benchmark: the renderer's own per-frame CPU cost on a 20,000-shape
 * board, against a counting fake backend (no rasterisation). This bounds the
 * JavaScript half of the 18ms frame budget (55 fps); raster cost is only
 * measurable in the browser (see dev/bench-entry.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyDoc, createStore, type Store } from '@/core/store';
import { createCamera, fitTo } from '@/core/camera';
import type { Camera } from '@/core/types';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { createFakeBackend } from '@/render/backends/fake';
import { createRenderer, type Renderer } from '@/render/renderer';
import { buildCameraPath, insertStress, summarizeFrames } from '@/dev/stress';

const BUDGET_MS = 18;
let queue: Array<(t: number) => void> = [];
let clock = 0;

beforeEach(() => {
  registerAllShapeUtils();
  queue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => queue.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {
    queue = [];
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Run exactly the queued frames once; returns wall ms spent. */
function oneFrame(): number {
  const q = queue;
  queue = [];
  clock += 16;
  const t0 = performance.now();
  for (const cb of q) cb(clock);
  return performance.now() - t0;
}

function settle(): void {
  for (let i = 0; i < 400 && queue.length > 0; i++) oneFrame();
}

interface Rig {
  store: Store;
  renderer: Renderer;
  bounds: { x: number; y: number; w: number; h: number };
}

function makeRig(tiles: boolean): Rig {
  const store = createStore(createEmptyDoc('bench'));
  const backend = createFakeBackend();
  const renderer = createRenderer({ host: {} as HTMLElement, store, backend, resolve: (c) => (c.startsWith('#') ? c : '#445566'), tiles });
  renderer.resize(1920, 1080, 1);
  renderer.start();
  const run = insertStress(store, { count: 20000, layout: 'grid' });
  return { store, renderer, bounds: run.bounds };
}

function measure(rig: Rig, cams: Camera[]): ReturnType<typeof summarizeFrames> {
  const times: number[] = [];
  for (const cam of cams) {
    rig.store.setCamera(cam);
    rig.renderer.invalidate('all');
    times.push(oneFrame());
  }
  return summarizeFrames(times);
}

function panPath(base: Camera, n: number, dx: number): Camera[] {
  const out: Camera[] = [];
  for (let i = 0; i < n; i++) out.push({ ...base, cx: base.cx + i * dx });
  return out;
}

const fmt = (s: ReturnType<typeof summarizeFrames>): string =>
  `p50 ${s.p50.toFixed(2)}  p95 ${s.p95.toFixed(2)}  worst ${s.worst.toFixed(2)} ms`;

describe('20k-shape per-frame CPU (fake backend)', () => {
  const results: string[] = [];
  const zooms: Array<[string, (b: Rig['bounds']) => Camera]> = [
    ['fit (all 20k visible)', (b) => fitTo(b, 1920, 1080, 48)],
    ['mid  (~1-2k visible)', (b) => createCamera(b.x + b.w / 2, b.y + b.h / 2, 0.25)],
    ['close (~50 visible)', (b) => createCamera(b.x + b.w / 2, b.y + b.h / 2, 1.5)],
  ];

  for (const tiles of [true, false]) {
    for (const [name, camOf] of zooms) {
      it(`${tiles ? 'tiles ' : 'direct'} pan @ ${name}`, () => {
        const rig = makeRig(tiles);
        const base = camOf(rig.bounds);
        rig.store.setCamera(base);
        rig.renderer.invalidate('all');
        settle(); // warm: ordered cache, bounds cache, tiles
        // Slow pan (3 css px / frame): the realistic hand-drag case.
        const s = measure(rig, panPath(base, 120, 3 / Math.max(base.mantissa * 10 ** base.decade, 1e-9)));
        results.push(`${tiles ? 'tiles ' : 'direct'} pan  ${name.padEnd(24)} ${fmt(s)}  mode=${rig.renderer.stats.mode}`);
        // JS cost must leave most of the 18ms budget for the browser's raster work.
        if (tiles) expect(s.p95).toBeLessThan(BUDGET_MS / 2);
        // Direct drawing of all 20k at fit is the tiles-off baseline; it is
        // reported but not asserted (that is exactly what tiles exist to fix).
        else if (!name.startsWith('fit')) expect(s.p50).toBeLessThan(BUDGET_MS);
        rig.renderer.dispose();
      });
    }
  }

  it('tiles: continuous zoom path (bucket changes, stand-ins, refinement)', () => {
    const rig = makeRig(true);
    const path = buildCameraPath(rig.bounds, 1920, 1080, 240);
    rig.store.setCamera(path[0] as Camera);
    rig.renderer.invalidate('all');
    settle();
    const s = measure(rig, path);
    results.push(`tiles  camera path (pan+zoom)  ${''.padEnd(5)} ${fmt(s)}`);
    expect(s.p95).toBeLessThan(BUDGET_MS);
    rig.renderer.dispose();
  });

  it('direct: continuous zoom path', () => {
    const rig = makeRig(false);
    const path = buildCameraPath(rig.bounds, 1920, 1080, 120);
    rig.store.setCamera(path[0] as Camera);
    rig.renderer.invalidate('all');
    settle();
    const s = measure(rig, path);
    results.push(`direct camera path (pan+zoom)  ${''.padEnd(5)} ${fmt(s)}`);
    expect(s.p50).toBeLessThan(BUDGET_MS);
    rig.renderer.dispose();
  });

  it('edit latency on 20k: add one shape, then settle tiles', () => {
    const rig = makeRig(true);
    const base = fitTo(rig.bounds, 1920, 1080, 48);
    rig.store.setCamera(base);
    rig.renderer.invalidate('all');
    settle();
    const times: number[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      rig.store.transact('add', (tx) => ids.push(tx.add({ type: 'geo', x: 500 + i * 300, y: 500, w: 100, h: 60 }).id));
      rig.renderer.invalidate('all');
      times.push(oneFrame());
    }
    const s = summarizeFrames(times);
    results.push(`tiles  add-shape frame (20k)   ${''.padEnd(5)} ${fmt(s)}`);
    const upd: number[] = [];
    for (let i = 0; i < 10; i++) {
      rig.store.transact('move', (tx) => tx.update(ids[i] as string, { x: 520 + i * 300 } as never));
      rig.renderer.invalidate('all');
      upd.push(oneFrame());
    }
    const u = summarizeFrames(upd);
    results.push(`tiles  move-shape frame (20k)  ${''.padEnd(5)} ${fmt(u)}`);
    expect(s.p50).toBeLessThan(60);
    expect(u.p50).toBeLessThan(BUDGET_MS);
    rig.renderer.dispose();
  });

  it('prints the table', () => {
    // eslint-disable-next-line no-console
    console.log('\nper-frame CPU, 20k shapes, 1920x1080, fake backend\n' + results.join('\n'));
    expect(results.length).toBeGreaterThan(0);
  });
});
