/**
 * Perf HUD — DEVELOPMENT TOOLING ONLY, opt-in via mountPerfHud().
 *
 * Nothing self-attaches on import. The caller mounts it explicitly, and a
 * handle's destroy() removes the element, its key listener and its frame loop.
 *
 * Cost discipline (a perf overlay that distorts the thing it measures is worse
 * than none):
 *   - The frame loop runs ONLY while the HUD is visible. Hidden = zero rAF.
 *   - Per frame: one timestamp diff written into preallocated Float64Arrays.
 *     No allocation, no DOM access.
 *   - DOM text updates at most every `refreshMs` (default 250 ms, 4 Hz), into
 *     nodes created once at mount. Nothing is rebuilt with innerHTML.
 *   - The sparkline canvas redraws on the same 4 Hz tick.
 *
 * Honesty about the numbers:
 *   - "fps" and "frame" are the browser's frame cadence, sampled by this HUD's
 *     own rAF. The average is over a rolling window (default 1 s) so the number
 *     reads steadily. The sparkline is raw per-frame intervals, so a single
 *     slow frame still shows as a spike.
 *   - "render" is renderer.stats.frameMs, the cost of the last draw.
 *   - The tiles line reads renderer.stats (mode, tilesBlitted/tilesDrawn,
 *     tilesCached, tilesPending, tileHitRate): "off" with the cache disabled,
 *     "direct" when too few shapes are in view to tile.
 *   - JS heap reads performance.memory, which exists only in Chromium. Elsewhere
 *     the field says so rather than going blank.
 *
 * The sparkline and text colours come from the --ui-* tokens in tokens.css.
 */

import type { Editor } from '@/editor';
import { scaleOf } from '@/core/camera';
import './perf-hud.css';

export interface PerfHudOpts {
  /** Start shown. Default false: the HUD is hidden until toggled on. */
  visible?: boolean;
  /**
   * Optional keyboard toggle, matched against KeyboardEvent.key (e.g. 'F9').
   * Default null: no key listener is attached.
   */
  toggleKey?: string | null;
  /** How often the text and sparkline refresh, in ms. Default 250. */
  refreshMs?: number;
  /** Rolling window for the fps and frame averages, in ms. Default 1000. */
  windowMs?: number;
}

export interface PerfHudHandle {
  setVisible(on: boolean): void;
  readonly visible: boolean;
  destroy(): void;
}

/** Raw frame intervals kept for the sparkline and the window. */
const RING = 256;
/** How many of the most recent intervals the sparkline draws. */
const SPARK_SAMPLES = 120;
const SPARK_CSS_W = 240;
const SPARK_CSS_H = 32;
/** Longer gaps are a paused tab, not frames; they are not recorded. */
const MAX_GAP_MS = 1000;
/** Frame budget at 55 fps. Frames past it are drawn in the warning colour. */
const BUDGET_MS = 1000 / 55;

const SKELETON = `
<div class="perf-hud__head"><span class="perf-hud__fps" data-f="fps">--</span><span class="perf-hud__unit">fps</span><span class="perf-hud__muted" data-f="frame"></span></div>
<canvas class="perf-hud__spark" data-f="spark" width="${SPARK_CSS_W}" height="${SPARK_CSS_H}" aria-hidden="true"></canvas>
<dl class="perf-hud__grid">
  <dt>shapes</dt><dd data-f="shapes">--</dd>
  <dt>zoom</dt><dd data-f="zoom">--</dd>
  <dt>camera</dt><dd data-f="cam">--</dd>
  <dt>render</dt><dd data-f="render">--</dd>
  <dt>tiles</dt><dd data-f="tiles">--</dd>
  <dt>heap</dt><dd data-f="heap">--</dd>
</dl>`;

interface Memory {
  usedJSHeapSize: number;
}

function fmtCoord(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return v.toExponential(3);
  return v.toFixed(1);
}

function fmtScale(s: number): string {
  if (s >= 1000 || s < 0.001) return s.toExponential(2);
  return s.toFixed(s < 1 ? 4 : 2);
}

function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

export function mountPerfHud(host: HTMLElement, editor: Editor, opts: PerfHudOpts = {}): PerfHudHandle {
  const refreshMs = opts.refreshMs ?? 250;
  const windowMs = opts.windowMs ?? 1000;

  const root = document.createElement('div');
  root.className = 'perf-hud';
  root.hidden = true;
  root.innerHTML = SKELETON;
  host.appendChild(root);

  const el = {
    fps: root.querySelector<HTMLElement>('[data-f="fps"]')!,
    frame: root.querySelector<HTMLElement>('[data-f="frame"]')!,
    spark: root.querySelector<HTMLCanvasElement>('[data-f="spark"]')!,
    shapes: root.querySelector<HTMLElement>('[data-f="shapes"]')!,
    zoom: root.querySelector<HTMLElement>('[data-f="zoom"]')!,
    cam: root.querySelector<HTMLElement>('[data-f="cam"]')!,
    render: root.querySelector<HTMLElement>('[data-f="render"]')!,
    tiles: root.querySelector<HTMLElement>('[data-f="tiles"]')!,
    heap: root.querySelector<HTMLElement>('[data-f="heap"]')!,
  };

  // Ring of raw frame intervals and the timestamp each was observed at.
  // Preallocated: the frame loop never allocates.
  const intervals = new Float64Array(RING);
  const stamps = new Float64Array(RING);
  let head = 0; // next write slot
  let filled = 0;

  let visible = false;
  let raf: number | null = null;
  let lastT: number | null = null;
  let lastRefresh: number | null = null;
  let ctx: CanvasRenderingContext2D | null = null;
  let sparkDpr = 0;

  function onFrame(t: number): void {
    raf = null;
    if (lastT !== null) {
      const dt = t - lastT;
      if (dt > 0 && dt < MAX_GAP_MS) {
        intervals[head] = dt;
        stamps[head] = t;
        head = (head + 1) % RING;
        if (filled < RING) filled++;
      }
    }
    lastT = t;
    if (lastRefresh === null || t - lastRefresh >= refreshMs) {
      lastRefresh = t;
      refresh(t);
    }
    raf = requestAnimationFrame(onFrame);
  }

  /** Rolling window: intervals observed within `windowMs` of `now`, newest first. */
  function windowStats(now: number): { count: number; sum: number; worst: number } {
    let count = 0;
    let sum = 0;
    let worst = 0;
    for (let k = 0; k < filled; k++) {
      const idx = (head - 1 - k + RING) % RING;
      if (now - (stamps[idx] ?? 0) > windowMs) break;
      const v = intervals[idx] ?? 0;
      count++;
      sum += v;
      if (v > worst) worst = v;
    }
    return { count, sum, worst };
  }

  function drawSpark(): void {
    const canvas = el.spark;
    const dpr = globalThis.devicePixelRatio || 1;
    if (sparkDpr !== dpr) {
      canvas.width = Math.round(SPARK_CSS_W * dpr);
      canvas.height = Math.round(SPARK_CSS_H * dpr);
      canvas.style.width = `${SPARK_CSS_W}px`;
      canvas.style.height = `${SPARK_CSS_H}px`;
      ctx = canvas.getContext('2d');
      sparkDpr = dpr;
    }
    if (!ctx) return;
    const cs = getComputedStyle(root);
    const ok = cs.getPropertyValue('--ui-accent').trim() || '#2f6fed';
    const bad = cs.getPropertyValue('--ui-danger').trim() || '#e03131';
    const grid = cs.getPropertyValue('--ui-border-strong').trim() || '#c2c2c8';

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const shown = Math.min(SPARK_SAMPLES, filled);
    // Scale: at least two budgets tall, grown to fit the tallest raw sample.
    let top = BUDGET_MS * 2;
    for (let k = 0; k < shown; k++) {
      const v = intervals[(head - 1 - k + RING) % RING] ?? 0;
      if (v > top) top = v;
    }
    const barW = w / SPARK_SAMPLES;
    const yBudget = h - (BUDGET_MS / top) * h;
    ctx.fillStyle = grid;
    ctx.fillRect(0, yBudget, w, Math.max(1, dpr));

    for (let k = 0; k < shown; k++) {
      const v = intervals[(head - 1 - k + RING) % RING] ?? 0;
      const bh = Math.max(1, (Math.min(v, top) / top) * h);
      // Newest sample on the right.
      const x = w - (k + 1) * barW;
      ctx.fillStyle = v > BUDGET_MS ? bad : ok;
      ctx.fillRect(x, h - bh, Math.max(1, barW - dpr), bh);
    }
  }

  function refresh(now: number): void {
    const stats = editor.renderer.stats;
    const { count, sum, worst } = windowStats(now);

    if (count >= 2 && sum > 0) {
      const avg = sum / count;
      el.fps.textContent = (1000 / avg).toFixed(1);
      el.frame.textContent = `${avg.toFixed(1)} ms avg · ${worst.toFixed(1)} ms worst`;
    } else {
      el.fps.textContent = '--';
      el.frame.textContent = 'sampling…';
    }
    drawSpark();

    el.shapes.textContent = `${stats.visible.toLocaleString('en-US')} visible / ${stats.total.toLocaleString('en-US')} total`;

    const cam = editor.camera;
    el.zoom.textContent = `×${fmtScale(scaleOf(cam))}`;
    el.cam.textContent = `${fmtCoord(cam.cx)}, ${fmtCoord(cam.cy)}`;
    el.render.textContent = `${stats.frameMs.toFixed(2)} ms draw`;

    const tiles = stats.tilesBlitted + stats.tilesDrawn;
    if (!stats.tilesEnabled) {
      el.tiles.textContent = 'off';
      el.tiles.title = 'Tile cache disabled (renderer.setTilesEnabled).';
    } else if (stats.mode === 'direct') {
      el.tiles.textContent = `direct (${stats.visible.toLocaleString('en-US')} in view)`;
      el.tiles.title = 'Few shapes in view: drawn directly, which is cheaper and crisper than tiles.';
    } else {
      const pct = tiles > 0 ? Math.round((stats.tilesBlitted / tiles) * 100) : 100;
      const pending = stats.tilesPending > 0 ? ` · ${stats.tilesPending} pending` : '';
      el.tiles.textContent = `${pct}% ready (${stats.tilesBlitted}/${tiles}) · ${stats.tilesCached} cached · ${Math.round(stats.tileHitRate * 100)}% hit${pending}`;
      el.tiles.title =
        'This frame: tiles blitted from cache / visible tiles. Not-ready tiles are drawn directly or stood in by a scaled neighbour zoom level.';
    }

    const mem = (performance as unknown as { memory?: Memory }).memory;
    el.heap.textContent = mem
      ? `${(mem.usedJSHeapSize / 1048576).toFixed(1)} MB used`
      : 'n/a (Chromium only)';
  }

  function setVisible(on: boolean): void {
    if (on === visible) return;
    visible = on;
    root.hidden = !on;
    if (on) {
      lastT = null;
      lastRefresh = null;
      raf = requestAnimationFrame(onFrame);
    } else if (raf !== null) {
      cancelAnimationFrame(raf);
      raf = null;
    }
  }

  const onKey = (e: KeyboardEvent): void => {
    if (e.repeat || isTypingTarget(e.target)) return;
    if (e.key !== opts.toggleKey) return;
    e.preventDefault();
    setVisible(!visible);
  };
  if (opts.toggleKey) window.addEventListener('keydown', onKey);

  if (opts.visible) setVisible(true);

  return {
    setVisible,
    get visible(): boolean {
      return visible;
    },
    destroy(): void {
      setVisible(false);
      if (opts.toggleKey) window.removeEventListener('keydown', onKey);
      root.remove();
    },
  };
}
