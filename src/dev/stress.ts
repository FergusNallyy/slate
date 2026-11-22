/**
 * Stress harness — DEVELOPMENT TOOLING ONLY.
 *
 * Nothing in the app imports this module. Load it on demand (a dynamic import
 * from the console or a dev-only menu) so the measurement never ships on the
 * main path.
 *
 * Shapes are created through the normal store API (Store.transact + Mutator.add)
 * so the benchmark exercises the real pipeline, not a bypass. All of them go in
 * ONE transaction, because 20,000 separate transactions would measure history
 * and listener churn instead of rendering.
 *
 * The pure parts (generateShapes, allocateMix, summarizeFrames, buildCameraPath,
 * formatReport) touch no DOM and are covered by node tests. runBenchmark takes
 * its frame scheduler and clock as injectables for the same reason.
 *
 * Target being measured: >= 55 fps sustained pan/zoom at 20,000 shapes. The
 * verdict is judged on the p95 frame interval (<= 1000/55 ms), which is stricter
 * than a mean and is what a user actually feels as a stutter.
 */

import type { Editor } from '@/editor';
import type { Store } from '@/core/store';
import type {
  Camera,
  Color,
  GeoKind,
  InkPoint,
  Rect,
  Shape,
  ShapeId,
  ShapeStyle,
  TextProps,
  Vec,
} from '@/core/types';
import { createCamera, fitTo, scaleOf } from '@/core/camera';

// ---------------------------------------------------------------------------
// Spec and generation
// ---------------------------------------------------------------------------

export type StressKind = 'geo' | 'draw' | 'text' | 'note' | 'arrow';
export const STRESS_KINDS: readonly StressKind[] = ['geo', 'draw', 'text', 'note', 'arrow'];

export type StressLayout = 'grid' | 'cluster' | 'scatter';

export interface StressSpec {
  /** Number of shapes to generate. */
  count: number;
  /**
   * Relative weights per kind. Omitted = equal weights. Kinds left out of a
   * provided mix get weight 0. Counts are apportioned exactly (largest remainder).
   */
  mix?: Partial<Record<StressKind, number>>;
  /** Default 'grid'. */
  layout?: StressLayout;
  /**
   * World coordinates of the layout's anchor (grid corner, cluster/scatter
   * centre). Default (0, 0). Use { x: 1e9, y: 1e9 } to test far-from-origin.
   */
  origin?: Vec;
  /** Grid pitch in world units. Default 200. */
  spacing?: number;
  /**
   * Cluster: disk radius. Scatter: half-extent of the square. Default: cluster
   * scales with sqrt(count) * spacing; scatter spans 1e6 units.
   */
  radius?: number;
  /** PRNG seed for mix shuffling, cluster and scatter positions. Default 1. */
  seed?: number;
}

/** Exactly the argument shape Mutator.add accepts. */
export type StressShapeInput = Partial<Shape> & Pick<Shape, 'type'>;

export interface GeneratedStress {
  shapes: StressShapeInput[];
  /** World AABB enclosing every generated shape. */
  bounds: Rect;
  counts: Record<StressKind, number>;
}

/** The project's stated target. */
export const TARGET_FPS = 55;
/** Frame budget at the target, in ms. */
export const FRAME_BUDGET_MS = 1000 / TARGET_FPS;

const SCATTER_RADIUS = 1e6;
const SIZE: Record<StressKind, { w: number; h: number }> = {
  geo: { w: 120, h: 80 },
  draw: { w: 60, h: 40 },
  text: { w: 120, h: 24 },
  note: { w: 120, h: 120 },
  arrow: { w: 80, h: 40 },
};
const GEOS: readonly GeoKind[] = ['rect', 'ellipse', 'diamond', 'roundRect'];
const STROKES: readonly Color[] = ['t:accent1', 't:accent2', 't:accent4', 't:accent5', 't:accent6', 't:accent8'];
const NOTE_FILLS: readonly Color[] = ['t:accent8', 't:accent3', 't:accent9', 't:accent7'];

/** mulberry32: small, fast, deterministic. Returns values in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertSpec(spec: StressSpec): void {
  if (!Number.isInteger(spec.count) || spec.count < 0) {
    throw new RangeError(`stress count must be a non-negative integer, got ${spec.count}`);
  }
  const layout = spec.layout ?? 'grid';
  if (layout !== 'grid' && layout !== 'cluster' && layout !== 'scatter') {
    throw new RangeError(`unknown stress layout "${String(layout)}"`);
  }
  const origin = spec.origin ?? { x: 0, y: 0 };
  if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y)) {
    throw new RangeError('stress origin must be finite');
  }
  if (spec.spacing !== undefined && !(spec.spacing > 0 && Number.isFinite(spec.spacing))) {
    throw new RangeError('stress spacing must be a positive finite number');
  }
  if (spec.radius !== undefined && !(spec.radius > 0 && Number.isFinite(spec.radius))) {
    throw new RangeError('stress radius must be a positive finite number');
  }
}

/**
 * Apportion `count` across the kinds in proportion to their weights, with the
 * counts summing to exactly `count` (largest-remainder method, ties by kind order).
 */
export function allocateMix(count: number, mix?: StressSpec['mix']): Record<StressKind, number> {
  const weights = STRESS_KINDS.map((k) => {
    const w = mix ? (mix[k] ?? 0) : 1;
    if (!Number.isFinite(w) || w < 0) throw new RangeError(`mix weight for "${k}" must be a finite number >= 0`);
    return w;
  });
  const total = weights.reduce((a, b) => a + b, 0);
  const out: Record<StressKind, number> = { geo: 0, draw: 0, text: 0, note: 0, arrow: 0 };
  if (count === 0) return out;
  if (total <= 0) throw new RangeError('stress mix needs at least one positive weight');

  const exact = weights.map((w) => (count * w) / total);
  const base = exact.map((e) => Math.floor(e));
  let rest = count - base.reduce((a, b) => a + b, 0);
  const order = STRESS_KINDS.map((_, i) => i).sort((a, b) => {
    const fa = (exact[a] ?? 0) - (base[a] ?? 0);
    const fb = (exact[b] ?? 0) - (base[b] ?? 0);
    return fb - fa || a - b;
  });
  for (let j = 0; rest > 0; j++, rest--) {
    const idx = order[j % order.length] ?? 0;
    base[idx] = (base[idx] ?? 0) + 1;
  }
  STRESS_KINDS.forEach((k, i) => {
    out[k] = base[i] ?? 0;
  });
  return out;
}

function labelProps(text: string, over: Partial<TextProps> = {}): TextProps {
  return {
    text,
    font: 'sans',
    fontSize: 18,
    bold: false,
    italic: false,
    align: 'center',
    valign: 'middle',
    color: 't:ink',
    ...over,
  };
}

function styleFor(stroke: Color): ShapeStyle {
  return { stroke, fill: 't:surface', fillStyle: 'none', strokeWidth: 'm', dash: 'solid', sketchiness: 0 };
}

function inkPoints(w: number, h: number): InkPoint[] {
  return [
    { x: 0, y: 0, p: 0.5 },
    { x: w * 0.33, y: h, p: 0.5 },
    { x: w * 0.66, y: 0, p: 0.5 },
    { x: w, y: h, p: 0.5 },
  ];
}

const COMMON = { parent: null, rotation: 0, opacity: 1, locked: false, hidden: false } as const;

function buildShape(kind: StressKind, i: number, x: number, y: number): StressShapeInput {
  const { w, h } = SIZE[kind];
  const stroke = STROKES[i % STROKES.length] ?? 't:ink';
  switch (kind) {
    case 'geo':
      return {
        ...COMMON,
        type: 'geo',
        geo: GEOS[i % GEOS.length] ?? 'rect',
        x,
        y,
        w,
        h,
        style: styleFor(stroke),
        label: labelProps(''),
      };
    case 'draw':
      return {
        ...COMMON,
        type: 'draw',
        x,
        y,
        w,
        h,
        points: inkPoints(w, h),
        style: styleFor(stroke),
        highlighter: false,
        closed: false,
      };
    case 'text':
      return {
        ...COMMON,
        type: 'text',
        x,
        y,
        w,
        h,
        props: labelProps(`Stress ${i}`, { align: 'left', valign: 'top', fontSize: 24 }),
        autoWidth: true,
      };
    case 'note':
      return {
        ...COMMON,
        type: 'note',
        x,
        y,
        w,
        h,
        props: labelProps(`Note ${i}`, { align: 'left', valign: 'top', font: 'hand', fontSize: 20 }),
        fill: NOTE_FILLS[i % NOTE_FILLS.length] ?? 't:accent8',
      };
    case 'arrow':
      return {
        ...COMMON,
        type: 'arrow',
        x,
        y,
        w,
        h,
        start: { kind: 'point', x, y },
        end: { kind: 'point', x: x + w, y: y + h },
        routing: 'straight',
        startHead: 'none',
        endHead: 'arrow',
        style: styleFor(stroke),
        label: labelProps('', { fontSize: 16 }),
      };
  }
}

/**
 * Pure generator: `spec.count` shapes laid out per `spec.layout`, in the mix
 * requested. Deterministic for a given spec (including seed). Touches no store.
 */
export function generateShapes(spec: StressSpec): GeneratedStress {
  assertSpec(spec);
  const n = spec.count;
  const rand = mulberry32(spec.seed ?? 1);
  const counts = allocateMix(n, spec.mix);

  const kinds: StressKind[] = [];
  for (const k of STRESS_KINDS) for (let i = 0; i < counts[k]; i++) kinds.push(k);
  for (let i = kinds.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = kinds[i] ?? 'geo';
    kinds[i] = kinds[j] ?? 'geo';
    kinds[j] = tmp;
  }

  const layout = spec.layout ?? 'grid';
  const origin = spec.origin ?? { x: 0, y: 0 };
  const spacing = spec.spacing ?? 200;
  const radius = spec.radius ?? (layout === 'scatter' ? SCATTER_RADIUS : (spacing * Math.sqrt(n)) / 2);
  const cols = Math.max(1, Math.ceil(Math.sqrt(n)));

  const shapes: StressShapeInput[] = new Array<StressShapeInput>(n);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < n; i++) {
    let x: number;
    let y: number;
    if (layout === 'grid') {
      x = origin.x + (i % cols) * spacing;
      y = origin.y + Math.floor(i / cols) * spacing;
    } else if (layout === 'cluster') {
      const angle = rand() * 2 * Math.PI;
      const r = radius * Math.sqrt(rand());
      x = origin.x + r * Math.cos(angle);
      y = origin.y + r * Math.sin(angle);
    } else {
      x = origin.x + (rand() * 2 - 1) * radius;
      y = origin.y + (rand() * 2 - 1) * radius;
    }
    const kind = kinds[i] ?? 'geo';
    shapes[i] = buildShape(kind, i, x, y);
    const { w, h } = SIZE[kind];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + w > maxX) maxX = x + w;
    if (y + h > maxY) maxY = y + h;
  }

  const bounds: Rect =
    n === 0 ? { x: origin.x, y: origin.y, w: 0, h: 0 } : { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  return { shapes, bounds, counts };
}

/**
 * Fractional indices strictly above `top`, fixed width, so 20,000 shapes never
 * produce 3,000-character keys. (indexBetween(prev, null) chained n times grows
 * about one character per seven appends.) Sorts correctly and keeps the store's
 * z-order contract: every new index compares greater than the existing top.
 */
function stressIndices(top: string | null, n: number): string[] {
  const prefix = top ?? '';
  const out: string[] = new Array<string>(n);
  for (let i = 0; i < n; i++) out[i] = prefix + i.toString(36).padStart(6, '0');
  return out;
}

// ---------------------------------------------------------------------------
// Insert and clear
// ---------------------------------------------------------------------------

export interface StressRun {
  readonly ids: readonly ShapeId[];
  readonly bounds: Rect;
  readonly counts: Readonly<Record<StressKind, number>>;
  readonly spec: StressSpec;
}

/** Ids this module created, per store and per page, for clearStress. */
const registry = new WeakMap<Store, Map<string, ShapeId[]>>();

/**
 * Generate the shapes and add them to the current page in ONE transaction.
 * Returns the ids so the caller can inspect them; clearStress(store) removes
 * exactly these later.
 */
export function insertStress(store: Store, spec: StressSpec): StressRun {
  const generated = generateShapes(spec);
  const top = store.childrenOf(null).at(-1)?.index ?? null;
  const indices = stressIndices(top, generated.shapes.length);

  const ids = store.transact(`Stress ${generated.shapes.length} shapes`, (tx) => {
    const created: ShapeId[] = [];
    for (let i = 0; i < generated.shapes.length; i++) {
      const input = generated.shapes[i];
      if (!input) continue;
      const shape = tx.add({ ...input, index: indices[i] ?? '' });
      created.push(shape.id);
    }
    return created;
  });

  let perStore = registry.get(store);
  if (!perStore) {
    perStore = new Map<string, ShapeId[]>();
    registry.set(store, perStore);
  }
  const pageId = store.pageId;
  const list = perStore.get(pageId) ?? [];
  for (const id of ids) list.push(id);
  perStore.set(pageId, list);

  return { ids, bounds: generated.bounds, counts: generated.counts, spec };
}

/**
 * Remove exactly the shapes insertStress added to the CURRENT page, in one
 * transaction. Shapes the user has since deleted are skipped. Shapes the user
 * parented under a stress shape are lifted to the page root first, so they
 * survive. Returns how many shapes were removed.
 */
export function clearStress(store: Store): number {
  const perStore = registry.get(store);
  const pageId = store.pageId;
  const ids = perStore?.get(pageId);
  if (!perStore || !ids) return 0;
  perStore.delete(pageId);

  const owned = new Set<ShapeId>(ids);
  const present = ids.filter((id) => store.get(id) !== undefined);
  if (present.length === 0) return 0;

  store.transact(`Clear stress ${present.length} shapes`, (tx) => {
    for (const id of present) {
      for (const child of store.childrenOf(id)) {
        if (!owned.has(child.id)) tx.reparent(child.id, null);
      }
    }
    for (const id of present) tx.remove(id);
  });
  return present.length;
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

export interface FrameStats {
  samples: number;
  p50: number;
  p95: number;
  worst: number;
  mean: number;
}

/** Nearest-rank percentile on an ascending-sorted array. */
function nearestRank(sorted: Float64Array, p: number): number {
  const n = sorted.length;
  const rank = Math.min(n, Math.max(1, Math.ceil((p / 100) * n)));
  return sorted[rank - 1] ?? 0;
}

/**
 * p50 / p95 / worst / mean of a series of frame times in ms. Percentiles are
 * nearest-rank: over 1..100, p50 is 50 and p95 is 95. Empty input gives zeros.
 */
export function summarizeFrames(samples: readonly number[]): FrameStats {
  const n = samples.length;
  if (n === 0) return { samples: 0, p50: 0, p95: 0, worst: 0, mean: 0 };
  const sorted = Float64Array.from(samples).sort();
  let sum = 0;
  for (const v of samples) sum += v;
  return {
    samples: n,
    p50: nearestRank(sorted, 50),
    p95: nearestRank(sorted, 95),
    worst: sorted[n - 1] ?? 0,
    mean: sum / n,
  };
}

// ---------------------------------------------------------------------------
// Scripted camera path
// ---------------------------------------------------------------------------

/**
 * Pan across the content at 2x fit, zoom in 4x, then zoom back out. Pure: the
 * same bounds and viewport always give the same path. Frame counts: 40% pan,
 * 30% zoom in, the rest zoom out.
 */
export function buildCameraPath(bounds: Rect, vw: number, vh: number, frames: number): Camera[] {
  if (frames <= 0) return [];
  const base = fitTo(bounds, vw, vh, 48);
  const s1 = scaleOf(base) * 2;
  const x0 = bounds.x;
  const x1 = bounds.x + bounds.w;
  const cy = bounds.y + bounds.h / 2;

  const panN = Math.round(frames * 0.4);
  const inN = Math.round(frames * 0.3);
  const outN = frames - panN - inN;
  const out: Camera[] = [];

  for (let k = 0; k < panN; k++) {
    const t = panN <= 1 ? 0 : k / (panN - 1);
    out.push(createCamera(x0 + (x1 - x0) * t, cy, s1));
  }
  for (let k = 0; k < inN; k++) {
    const t = (k + 1) / inN;
    out.push(createCamera(x1, cy, s1 * Math.pow(4, t)));
  }
  for (let k = 0; k < outN; k++) {
    const t = 1 - (k + 1) / outN;
    out.push(createCamera(x1, cy, s1 * Math.pow(4, t)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Benchmark runner
// ---------------------------------------------------------------------------

export interface BenchEnv {
  userAgent: string;
  devicePixelRatio: number;
  viewport: string;
  /** 'visible' is required for a valid number: background tabs throttle rAF. */
  visibility: string;
}

export interface BenchmarkOptions {
  /** Camera frames to drive. Default 240 (about 4 s at 60 fps). */
  frames?: number;
  /** Leading frames to discard (first ordered-cache build, JIT). Default 10. */
  warmupFrames?: number;
  /** Keep the inserted shapes afterwards. Default false. */
  keepShapes?: boolean;
  /** Abort (and report aborted) after this much wall time. Default 60000. */
  maxWallMs?: number;
  /** Frame scheduler. Default requestAnimationFrame. Injected by tests. */
  requestFrame?: (cb: (timestamp: number) => void) => void;
  /** Clock for the wall-time guard. Default performance.now. Injected by tests. */
  now?: () => number;
  /** Shown in the report heading. */
  label?: string;
}

export interface BenchmarkResult {
  label: string;
  spec: StressSpec;
  counts: Record<StressKind, number>;
  requested: number;
  inserted: number;
  /** Shapes on the page while the benchmark ran (the store's own count). */
  totalOnPage: number;
  warmupFrames: number;
  /** Timed frame intervals, after warm-up. */
  frameMs: FrameStats;
  /** Renderer's own draw cost per frame (renderer.stats.frameMs), same frames. */
  renderMs: FrameStats;
  sustainedFps: number;
  budgetMs: number;
  overBudget: number;
  aborted: boolean;
  meetsTarget: boolean;
  env: BenchEnv;
  recordedAt: string;
}

function defaultNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function defaultRequestFrame(cb: (timestamp: number) => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(cb);
  else setTimeout(() => cb(Date.now()), 16);
}

function readEnv(vw: number, vh: number): BenchEnv {
  return {
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'node',
    devicePixelRatio: (globalThis as { devicePixelRatio?: number }).devicePixelRatio ?? 1,
    viewport: `${vw}x${vh} CSS px`,
    visibility: typeof document !== 'undefined' ? document.visibilityState : 'n/a',
  };
}

/**
 * Insert the shapes (outside the timed window), drive the camera path one
 * camera per frame, and sample the frame intervals and render cost. Resolves
 * once the path is exhausted, then clears the shapes unless keepShapes is set.
 */
export function runBenchmark(
  editor: Editor,
  spec: StressSpec,
  opts: BenchmarkOptions = {}
): Promise<BenchmarkResult> {
  const frames = opts.frames ?? 240;
  const warmup = opts.warmupFrames ?? 10;
  const maxWallMs = opts.maxWallMs ?? 60000;
  const now = opts.now ?? defaultNow;
  const requestFrame = opts.requestFrame ?? defaultRequestFrame;
  const store = editor.store;

  const run = insertStress(store, spec);
  const totalOnPage = store.index.size;
  const path = buildCameraPath(run.bounds, editor.vw, editor.vh, frames);
  const env = readEnv(editor.vw, editor.vh);
  const intervals: number[] = [];
  const renderCost: number[] = [];
  const startWall = now();

  return new Promise<BenchmarkResult>((resolve, reject) => {
    let k = 0;
    let prev: number | null = null;
    let aborted = false;

    const finish = (): void => {
      if (!opts.keepShapes) clearStress(store);
      const frameMs = summarizeFrames(intervals);
      const sustainedFps = frameMs.mean > 0 ? 1000 / frameMs.mean : 0;
      let overBudget = 0;
      for (const v of intervals) if (v > FRAME_BUDGET_MS) overBudget++;
      resolve({
        label: opts.label ?? 'stress',
        spec,
        counts: run.counts,
        requested: spec.count,
        inserted: run.ids.length,
        totalOnPage,
        warmupFrames: warmup,
        frameMs,
        renderMs: summarizeFrames(renderCost),
        sustainedFps,
        budgetMs: FRAME_BUDGET_MS,
        overBudget,
        aborted,
        meetsTarget: !aborted && frameMs.samples > 0 && frameMs.p95 <= FRAME_BUDGET_MS,
        env,
        recordedAt: new Date().toISOString(),
      });
    };

    const tick = (t: number): void => {
      try {
        if (prev !== null && k > warmup) {
          intervals.push(t - prev);
          renderCost.push(editor.renderer.stats.frameMs);
        }
        prev = t;
        if (k > 0 && now() - startWall > maxWallMs) {
          aborted = true;
          finish();
          return;
        }
        if (k >= path.length) {
          finish();
          return;
        }
        editor.setCamera(path[k] as Camera);
        k++;
        requestFrame(tick);
      } catch (err) {
        if (!opts.keepShapes) clearStress(store);
        reject(err);
      }
    };

    requestFrame(tick);
  });
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function describeMix(counts: Record<StressKind, number>): string {
  return STRESS_KINDS.map((k) => `${k} ${counts[k].toLocaleString('en-US')}`).join(', ');
}

/**
 * Markdown-flavoured text that can be pasted straight into a report or an issue.
 */
export function formatReport(r: BenchmarkResult): string {
  const f = (v: number): string => `${v.toFixed(2)} ms`;
  const origin = r.spec.origin ?? { x: 0, y: 0 };
  const lines = [
    `## Slate stress benchmark: ${r.label}`,
    '',
    `- Recorded: ${r.recordedAt}`,
    `- Shapes: ${r.inserted.toLocaleString('en-US')} inserted (requested ${r.requested.toLocaleString('en-US')}), ${r.totalOnPage.toLocaleString('en-US')} on page`,
    `- Layout: ${r.spec.layout ?? 'grid'}, origin (${origin.x}, ${origin.y})`,
    `- Mix: ${describeMix(r.counts)}`,
    `- Environment: ${r.env.userAgent}`,
    `- Viewport: ${r.env.viewport}, devicePixelRatio ${r.env.devicePixelRatio}, page ${r.env.visibility}`,
    `- Timed frames: ${r.frameMs.samples} (after ${r.warmupFrames} warm-up)${r.aborted ? ' — ABORTED, partial' : ''}`,
    '',
    '| Measure | p50 | p95 | worst | mean |',
    '|---|---|---|---|---|',
    `| Frame interval | ${f(r.frameMs.p50)} | ${f(r.frameMs.p95)} | ${f(r.frameMs.worst)} | ${f(r.frameMs.mean)} |`,
    `| Render cost | ${f(r.renderMs.p50)} | ${f(r.renderMs.p95)} | ${f(r.renderMs.worst)} | ${f(r.renderMs.mean)} |`,
    '',
    `Sustained: ${r.sustainedFps.toFixed(1)} fps`,
    `Frames over the ${r.budgetMs.toFixed(1)} ms budget: ${r.overBudget} of ${r.frameMs.samples}`,
    `Target: >= ${TARGET_FPS} fps, judged on p95 frame interval <= ${r.budgetMs.toFixed(1)} ms -> ${r.meetsTarget ? 'PASS' : 'FAIL'}`,
  ];
  return lines.join('\n');
}
