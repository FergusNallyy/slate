/**
 * Fake renderer backend — for tests and node micro-benchmarks only.
 *
 * Implements RendererBackend with painters that do nothing but count calls, so
 * the renderer's own CPU cost (culling, ordering, LOD, tile bookkeeping, shape
 * util logic) can be measured and asserted without a canvas. It says nothing
 * about raster cost; that only the real browser can measure.
 */

import type { Rect, ViewState } from '@/core/types';
import type { Layer, Painter, RendererBackend, TextMetricsResult, TextRun } from './types';

export interface FakeCounters {
  /** Painter calls, by method name, across every painter. */
  calls: Record<string, number>;
  /** Total painter calls. */
  total: number;
  begins: Record<Layer, number>;
  offscreens: number;
  commits: number;
  blits: Array<{ layer: Layer; dst: Rect; /** painter target of the tile bitmap */ target: string }>;
  closed: number;
  /** Largest |tx| / |ty| ever passed to setTransform (precision checks). */
  maxTranslate: number;
  nonFinite: number;
}

export interface FakeBackend extends RendererBackend {
  readonly counters: FakeCounters;
  /** Per-painter log hook, e.g. to record setTransform arguments. */
  onCall?: (target: string, name: string, args: readonly unknown[]) => void;
  reset(): void;
}

const METHODS = [
  'save',
  'restore',
  'setTransform',
  'setAlpha',
  'setBlend',
  'beginPath',
  'moveTo',
  'lineTo',
  'quadTo',
  'cubicTo',
  'arc',
  'rect',
  'roundRect',
  'ellipse',
  'closePath',
  'fill',
  'stroke',
  'clip',
  'fillCached',
  'strokeCached',
  'drawText',
  'drawImage',
] as const;

export function createFakeBackend(): FakeBackend {
  const counters: FakeCounters = {
    calls: {},
    total: 0,
    begins: { static: 0, active: 0, overlay: 0 },
    offscreens: 0,
    commits: 0,
    blits: [],
    closed: 0,
    maxTranslate: 0,
    nonFinite: 0,
  };

  function makePainter(target: string): Painter {
    const p: Record<string, unknown> = {};
    for (const name of METHODS) {
      p[name] = (...args: unknown[]): void => {
        counters.calls[name] = (counters.calls[name] ?? 0) + 1;
        counters.total++;
        if (name === 'setTransform') {
          const tx = args[0] as number;
          const ty = args[1] as number;
          if (!Number.isFinite(tx) || !Number.isFinite(ty)) counters.nonFinite++;
          else {
            const m = Math.max(Math.abs(tx), Math.abs(ty));
            if (m > counters.maxTranslate) counters.maxTranslate = m;
          }
        }
        backend.onCall?.(target, name, args);
      };
    }
    p.measureText = (run: TextRun): TextMetricsResult => ({
      w: run.text.length * run.size * 0.55,
      h: run.size * run.lineHeight,
      lines: [run.text],
      lineHeight: run.size * run.lineHeight,
    });
    // Lets tests attribute a draw to 'static' / 'active' / 'tile#N'.
    p.target = target;
    return p as unknown as Painter;
  }

  const layers: Record<Layer, Painter> = {
    static: makePainter('static'),
    active: makePainter('active'),
    overlay: makePainter('overlay'),
  };

  let tileNo = 0;
  const backend: FakeBackend = {
    kind: 'canvas2d',
    counters,
    attach(): void {},
    resize(): void {},
    begin(layer: Layer, _view: ViewState): Painter {
      counters.begins[layer]++;
      return layers[layer];
    },
    end(): void {},
    createOffscreen() {
      counters.offscreens++;
      const tag = `tile#${tileNo++}`;
      const painter = makePainter(tag);
      return {
        painter,
        commit: (): ImageBitmap => {
          counters.commits++;
          return {
            target: tag,
            width: 512,
            height: 512,
            close: (): void => {
              counters.closed++;
            },
          } as unknown as ImageBitmap;
        },
      };
    },
    blit(layer: Layer, img: ImageBitmap, dst: Rect): void {
      counters.blits.push({ layer, dst: { ...dst }, target: (img as unknown as { target: string }).target });
    },
    dispose(): void {},
    reset(): void {
      counters.calls = {};
      counters.total = 0;
      counters.blits.length = 0;
      counters.offscreens = 0;
      counters.commits = 0;
      counters.closed = 0;
      counters.maxTranslate = 0;
      counters.nonFinite = 0;
      counters.begins = { static: 0, active: 0, overlay: 0 };
    },
  };
  return backend;
}
