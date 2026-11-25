/**
 * Dev-only console entry for the stress + benchmark harness.
 *
 * From main.ts, in dev builds only (keeps this module out of production):
 *
 *   if (import.meta.env.DEV) {
 *     const { installDevGlobals } = await import('@/dev/bench-entry');
 *     installDevGlobals({ store, renderer, editor });
 *   }
 *
 * then, in the devtools console:
 *
 *   await slateDev.stress(20000)            // insert 20k shapes (grid), fit the view
 *   await slateDev.bench()                  // camera-path benchmark on the real renderer
 *   await slateDev.bench({ compare: true }) // tiles OFF then tiles ON, same path
 *   slateDev.tiles(false)                   // A/B the tile cache by hand
 *   slateDev.semantic(false)                // A/B semantic zoom by hand
 *   slateDev.clear()                        // remove the stress shapes
 *
 * bench() resolves to { report, results, pass }; `report` is markdown ready to
 * paste, `results[i]` the raw numbers. It is also console.log'd.
 *
 * Robustness: the first `warmupFrames` frames are discarded; before the timed
 * run the renderer is parked on the path's first camera until its tiles settle;
 * any frame interval above `gapMs` (default 250) is a paused tab or a GC /
 * devtools hiccup, is NOT recorded and is counted in `gaps`; a hidden tab
 * aborts the run, because rAF is throttled there and the numbers are meaningless.
 */

import type { Editor } from '@/editor';
import type { Store } from '@/core/store';
import type { Camera } from '@/core/types';
import type { Renderer } from '@/render/renderer';
import {
  FRAME_BUDGET_MS,
  TARGET_FPS,
  buildCameraPath,
  clearStress,
  insertStress,
  type StressLayout,
  type StressRun,
  type StressSpec,
} from '@/dev/stress';
import { fitTo } from '@/core/camera';

export interface DevGlobalsDeps {
  store: Store;
  renderer: Renderer;
  editor: Editor;
}

export interface BenchOptions {
  /** Shapes to have on the page. Default 20000. Existing stress shapes are reused if enough. */
  count?: number;
  layout?: StressLayout;
  /** Camera frames timed (after warm-up). Default 360. */
  frames?: number;
  /** Frames discarded at the start. Default 30. */
  warmupFrames?: number;
  /** Intervals longer than this (ms) are treated as pauses and dropped. Default 250. */
  gapMs?: number;
  /** Run tiles OFF then tiles ON on the same path. Default false (current setting only). */
  compare?: boolean;
  /** Explicit configurations to run, overriding `compare`. */
  configs?: Array<{ label?: string; tiles?: boolean; semantic?: boolean }>;
  /** Leave the stress shapes on the page afterwards. Default false when bench inserted them. */
  keepShapes?: boolean;
  /** Give up after this much wall time per configuration. Default 60000. */
  maxWallMs?: number;
  label?: string;
}

export interface Percentiles {
  samples: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface BenchRunResult {
  label: string;
  tiles: boolean;
  semantic: boolean;
  shapes: number;
  /** Timed frame intervals (ms) between rAF callbacks. */
  frameMs: Percentiles;
  /** Renderer's own draw cost per frame (renderer.stats.frameMs). */
  renderMs: Percentiles;
  /** 1000 / mean interval. */
  fps: number;
  /** 1000 / p95 interval: the frame rate you can count on 95% of the time. */
  fpsP95: number;
  /** 1000 / p99 interval. */
  fpsP99: number;
  budgetMs: number;
  overBudget: number;
  gaps: number;
  /** Tile cache hit rate over the timed frames (null with tiles off). */
  tileHitRate: number | null;
  /** Fraction of timed frames drawn through tiles vs direct. */
  tileFrames: number;
  directFrames: number;
  /** Frames with tiles still pending (progressive refinement visible). */
  pendingFrames: number;
  tilesCached: number;
  aborted: string | null;
  meetsTarget: boolean;
}

export interface BenchOutput {
  report: string;
  results: BenchRunResult[];
  /** True when every configuration met the target (p95 interval <= 1000/55 ms). */
  pass: boolean;
}

export interface SlateDev {
  stress(n?: number, layout?: StressLayout): StressRun;
  clear(): number;
  bench(opts?: BenchOptions): Promise<BenchOutput>;
  tiles(on?: boolean): boolean;
  semantic(on?: boolean): boolean;
}

declare global {
  interface Window {
    slateDev?: SlateDev;
  }
}

function percentiles(values: readonly number[]): Percentiles {
  const n = values.length;
  if (n === 0) return { samples: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = Float64Array.from(values).sort();
  const at = (p: number): number => s[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))] as number;
  let sum = 0;
  for (const v of values) sum += v;
  return { samples: n, mean: sum / n, p50: at(50), p95: at(95), p99: at(99), max: s[n - 1] as number };
}

function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

/** Park on `cam` and wait (bounded) until the renderer has nothing pending. */
async function settleOn(editor: Editor, renderer: Renderer, cam: Camera, maxMs: number): Promise<void> {
  editor.setCamera(cam);
  renderer.invalidate('all');
  const t0 = performance.now();
  let calm = 0;
  while (performance.now() - t0 < maxMs && calm < 3) {
    await nextFrame();
    calm = renderer.stats.tilesPending === 0 ? calm + 1 : 0;
  }
}

async function runOne(
  deps: DevGlobalsDeps,
  path: readonly Camera[],
  cfg: { label: string; tiles: boolean; semantic: boolean },
  o: Required<Pick<BenchOptions, 'warmupFrames' | 'gapMs' | 'maxWallMs'>>,
): Promise<BenchRunResult> {
  const { editor, renderer, store } = deps;
  renderer.setTilesEnabled(cfg.tiles);
  renderer.setSemanticZoom(cfg.semantic);

  const intervals: number[] = [];
  const renderCost: number[] = [];
  let gaps = 0;
  let tileFrames = 0;
  let directFrames = 0;
  let pendingFrames = 0;
  let aborted: string | null = null;

  await settleOn(editor, renderer, path[0] as Camera, 5000);

  const start = performance.now();
  let prev = await nextFrame();
  for (let k = 0; k < path.length; k++) {
    if (document.visibilityState !== 'visible') {
      aborted = 'tab not visible (rAF throttled)';
      break;
    }
    if (performance.now() - start > o.maxWallMs) {
      aborted = 'wall-time limit';
      break;
    }
    editor.setCamera(path[k] as Camera);
    const t = await nextFrame();
    const dt = t - prev;
    prev = t;
    if (k < o.warmupFrames) {
      if (k === o.warmupFrames - 1) renderer.resetTileStats();
      continue;
    }
    if (dt > o.gapMs) {
      gaps++;
      continue;
    }
    intervals.push(dt);
    const st = renderer.stats;
    renderCost.push(st.frameMs);
    if (st.mode === 'tiles') tileFrames++;
    else directFrames++;
    if (st.tilesPending > 0) pendingFrames++;
  }

  const frameMs = percentiles(intervals);
  let over = 0;
  for (const v of intervals) if (v > FRAME_BUDGET_MS) over++;
  const hit = renderer.tileCache && cfg.tiles ? renderer.tileCache.stats.hitRate : null;
  return {
    label: cfg.label,
    tiles: cfg.tiles,
    semantic: cfg.semantic,
    shapes: store.index.size,
    frameMs,
    renderMs: percentiles(renderCost),
    fps: frameMs.mean > 0 ? 1000 / frameMs.mean : 0,
    fpsP95: frameMs.p95 > 0 ? 1000 / frameMs.p95 : 0,
    fpsP99: frameMs.p99 > 0 ? 1000 / frameMs.p99 : 0,
    budgetMs: FRAME_BUDGET_MS,
    overBudget: over,
    gaps,
    tileHitRate: hit,
    tileFrames,
    directFrames,
    pendingFrames,
    tilesCached: renderer.stats.tilesCached,
    aborted,
    meetsTarget: aborted === null && frameMs.samples > 0 && frameMs.p95 <= FRAME_BUDGET_MS,
  };
}

const ms = (v: number): string => v.toFixed(2);

export function formatBench(results: readonly BenchRunResult[], env: string, title: string): string {
  const lines = [
    `## Slate bench: ${title}`,
    '',
    `- Recorded: ${new Date().toISOString()}`,
    `- Environment: ${env}`,
    `- Target: >= ${TARGET_FPS} fps, judged on p95 frame interval <= ${FRAME_BUDGET_MS.toFixed(1)} ms`,
    '',
    '| config | shapes | frames | p50 ms | p95 ms | p99 ms | max ms | mean fps | fps@p95 | fps@p99 | >budget | gaps | render p50/p95 ms | tile hit | tiles/direct frames | pending frames | verdict |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    lines.push(
      `| ${r.label} | ${r.shapes} | ${r.frameMs.samples} | ${ms(r.frameMs.p50)} | ${ms(r.frameMs.p95)} | ${ms(r.frameMs.p99)} | ${ms(r.frameMs.max)} | ${r.fps.toFixed(1)} | ${r.fpsP95.toFixed(1)} | ${r.fpsP99.toFixed(1)} | ${r.overBudget} | ${r.gaps} | ${ms(r.renderMs.p50)}/${ms(r.renderMs.p95)} | ${r.tileHitRate === null ? 'n/a' : (r.tileHitRate * 100).toFixed(1) + '%'} | ${r.tileFrames}/${r.directFrames} | ${r.pendingFrames} | ${r.aborted ? 'ABORTED: ' + r.aborted : r.meetsTarget ? 'PASS' : 'FAIL'} |`
    );
  }
  return lines.join('\n');
}

export function installDevGlobals(deps: DevGlobalsDeps): SlateDev {
  const { store, renderer, editor } = deps;
  let lastRun: StressRun | null = null;

  function fitAll(run: StressRun): void {
    editor.setCamera(fitTo(run.bounds, editor.vw, editor.vh, 48));
    renderer.invalidate('all');
  }

  const dev: SlateDev = {
    stress(n = 20000, layout: StressLayout = 'grid'): StressRun {
      // A second run would stack coincident shapes on the first (same grid,
      // same origin): moving one then looks like the renderer left a stale
      // copy behind. Replace our own previous run, and place the new one clear
      // of anything else already on the page (a restored board, say).
      clearStress(store);
      const existing = store.ordered();
      let origin: { x: number; y: number } | undefined;
      if (existing.length > 0) {
        let maxX = -Infinity;
        let minY = Infinity;
        for (const s of existing) {
          if (s.x + s.w > maxX) maxX = s.x + s.w;
          if (s.y < minY) minY = s.y;
        }
        origin = { x: maxX + 2000, y: minY };
      }
      const spec: StressSpec = origin ? { count: n, layout, origin } : { count: n, layout };
      const run = insertStress(store, spec);
      lastRun = run;
      fitAll(run);
      return run;
    },

    clear(): number {
      lastRun = null;
      renderer.invalidate('all');
      return clearStress(store);
    },

    tiles(on?: boolean): boolean {
      if (on !== undefined) renderer.setTilesEnabled(on);
      return renderer.tilesEnabled;
    },

    semantic(on?: boolean): boolean {
      if (on !== undefined) renderer.setSemanticZoom(on);
      return renderer.semanticZoom;
    },

    async bench(opts: BenchOptions = {}): Promise<BenchOutput> {
      const count = opts.count ?? 20000;
      const frames = opts.frames ?? 360;
      const warmupFrames = opts.warmupFrames ?? 30;
      const gapMs = opts.gapMs ?? 250;
      const maxWallMs = opts.maxWallMs ?? 60000;
      const savedTiles = renderer.tilesEnabled;
      const savedSemantic = renderer.semanticZoom;
      const savedCamera = store.page.camera;

      let inserted = false;
      if (!lastRun || store.index.size < count) {
        if (lastRun) clearStress(store);
        lastRun = insertStress(store, { count, layout: opts.layout ?? 'grid' });
        inserted = true;
      }
      const run = lastRun;
      const path = buildCameraPath(run.bounds, editor.vw, editor.vh, frames + warmupFrames);

      const configs =
        opts.configs ??
        (opts.compare
          ? [
              { label: 'tiles OFF', tiles: false, semantic: true },
              { label: 'tiles ON', tiles: true, semantic: true },
            ]
          : [{ label: savedTiles ? 'tiles ON' : 'tiles OFF', tiles: savedTiles, semantic: savedSemantic }]);

      const results: BenchRunResult[] = [];
      try {
        for (const c of configs) {
          results.push(
            await runOne(
              deps,
              path,
              { label: c.label ?? `tiles ${c.tiles ?? savedTiles ? 'ON' : 'OFF'}`, tiles: c.tiles ?? savedTiles, semantic: c.semantic ?? savedSemantic },
              { warmupFrames, gapMs, maxWallMs },
            ),
          );
        }
      } finally {
        renderer.setTilesEnabled(savedTiles);
        renderer.setSemanticZoom(savedSemantic);
        if (inserted && !opts.keepShapes) {
          clearStress(store);
          lastRun = null;
        }
        editor.setCamera(savedCamera);
        renderer.invalidate('all');
      }

      const dpr = window.devicePixelRatio || 1;
      const env = `${navigator.userAgent}; viewport ${editor.vw}x${editor.vh} CSS px @ dpr ${dpr}; page ${document.visibilityState}`;
      const report = formatBench(results, env, opts.label ?? `${count} shapes`);
      // eslint-disable-next-line no-console
      console.log(report);
      return { report, results, pass: results.length > 0 && results.every((r) => r.meetsTarget) };
    },
  };

  window.slateDev = dev;
  return dev;
}
