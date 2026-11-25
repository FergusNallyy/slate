import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createEmptyDoc, createStore, type Store } from '@/core/store';
import { createCamera } from '@/core/camera';
import type { Shape, ShapeId } from '@/core/types';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { createFakeBackend, type FakeBackend } from '@/render/backends/fake';
import { createRenderer, type Renderer, type RendererOpts } from '@/render/renderer';
import { insertStress } from '@/dev/stress';

let rafQueue: Array<(t: number) => void> = [];
let clock = 0;

beforeEach(() => {
  registerAllShapeUtils();
  rafQueue = [];
  clock = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    rafQueue = [];
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Run animation frames until the renderer goes idle (or a safety cap). */
function settle(max = 200): number {
  let n = 0;
  while (rafQueue.length > 0 && n < max) {
    const q = rafQueue;
    rafQueue = [];
    clock += 16;
    for (const cb of q) cb(clock);
    n++;
  }
  return n;
}

interface Rig {
  store: Store;
  backend: FakeBackend;
  renderer: Renderer;
  theme: { ink: string };
}

function makeRig(extra: Partial<RendererOpts> = {}, vw = 1024, vh = 768): Rig {
  const store = createStore(createEmptyDoc('t'));
  const backend = createFakeBackend();
  const theme = { ink: '#111111' };
  const renderer = createRenderer({
    host: {} as HTMLElement,
    store,
    backend,
    resolve: (c) => (c === 't:ink' ? theme.ink : c.startsWith('#') ? c : '#336699'),
    ...extra,
  });
  renderer.resize(vw, vh, 1);
  renderer.start();
  return { store, backend, renderer, theme };
}

function addGeo(store: Store, x: number, y: number, w = 120, h = 80): ShapeId {
  return store.transact('add', (tx) => tx.add({ type: 'geo', x, y, w, h }).id);
}

function populate(store: Store, n: number): void {
  // ~n shapes in a grid that fills a 1024x768 view at scale 1.
  const cols = Math.ceil(Math.sqrt(n));
  const pitch = 1000 / cols;
  store.transact('fill', (tx) => {
    for (let i = 0; i < n; i++) {
      tx.add({ type: 'geo', x: (i % cols) * pitch, y: Math.floor(i / cols) * pitch * 0.75, w: pitch * 0.7, h: pitch * 0.5 });
    }
  });
}

describe('renderer: public surface', () => {
  it('keeps the existing API and defaults tiles on', () => {
    const { renderer } = makeRig();
    expect(renderer.tilesEnabled).toBe(true);
    expect(renderer.semanticZoom).toBe(true);
    for (const k of ['invalidate', 'invalidateArea', 'setActive', 'setSelected', 'setGhosted', 'setPreview', 'setOverlayPainter', 'resize', 'start', 'stop', 'dispose'] as const) {
      expect(typeof renderer[k]).toBe('function');
    }
    expect(renderer.stats.tilesBlitted).toBe(0);
    renderer.dispose();
  });

  it('view reflects resize and camera immediately, with no frame run', () => {
    const { renderer, store } = makeRig({}, 100, 100);
    rafQueue.length = 0;
    renderer.resize(800, 600, 2);
    expect(renderer.view.vw).toBe(800);
    expect(renderer.view.vh).toBe(600);
    expect(renderer.view.dw).toBe(1600);
    expect(renderer.view.dh).toBe(1200);
    store.setCamera(createCamera(5, 7, 2));
    expect(renderer.view.scale).toBe(4); // 2 css * dpr 2
    expect(renderer.view.originX).toBe(5 - 800 / 2 / 2);
  });

  it('tiles:false constructs with the cache off', () => {
    const { renderer, store, backend } = makeRig({ tiles: false });
    populate(store, 1500);
    settle();
    expect(renderer.tilesEnabled).toBe(false);
    expect(renderer.stats.mode).toBe('direct');
    expect(backend.counters.offscreens).toBe(0);
  });

  it('idles: no pending frame once settled', () => {
    const { store } = makeRig();
    populate(store, 1500);
    settle();
    expect(rafQueue.length).toBe(0);
  });
});

describe('renderer: tiles vs direct', () => {
  it('uses direct drawing for a sparse scene and tiles for a dense one', () => {
    const sparse = makeRig();
    populate(sparse.store, 50);
    settle();
    expect(sparse.renderer.stats.mode).toBe('direct');
    expect(sparse.renderer.stats.visible).toBeGreaterThan(0);

    const dense = makeRig();
    populate(dense.store, 3000);
    settle();
    expect(dense.renderer.stats.mode).toBe('tiles');
    expect(dense.renderer.stats.tilesCached).toBeGreaterThan(0);
    expect(dense.backend.counters.blits.length).toBeGreaterThan(0);
    expect(dense.renderer.stats.tilesPending).toBe(0);
  });

  it('panning over cached tiles rasterises nothing new', () => {
    const { store, backend, renderer } = makeRig();
    populate(store, 3000);
    settle();
    const before = backend.counters.offscreens;
    store.setCamera(createCamera(520, 390, 1)); // small pan, inside the prefetch ring
    renderer.invalidate('all');
    settle();
    expect(backend.counters.offscreens).toBe(before);
    expect(renderer.stats.tilesBlitted).toBeGreaterThan(0);
  });

  it('A/B switch: disabling tiles drops them and draws directly', () => {
    const { store, backend, renderer } = makeRig();
    populate(store, 3000);
    settle();
    expect(renderer.stats.mode).toBe('tiles');
    backend.reset();
    renderer.setTilesEnabled(false);
    settle();
    expect(renderer.stats.mode).toBe('direct');
    expect(renderer.stats.tilesCached).toBe(0);
    expect(backend.counters.blits.length).toBe(0);
    renderer.setTilesEnabled(true);
    settle();
    expect(renderer.stats.mode).toBe('tiles');
  });
});

describe('renderer: tile invalidation', () => {
  function dense(): Rig & { id: ShapeId } {
    const rig = makeRig();
    populate(rig.store, 3000);
    const id = addGeo(rig.store, 100, 100);
    settle();
    expect(rig.renderer.stats.mode).toBe('tiles');
    rig.backend.reset();
    return { ...rig, id };
  }

  it('an edit re-rasterises only the tiles around the shape', () => {
    const { store, backend, renderer, id } = dense();
    const total = renderer.stats.tilesCached;
    store.transact('move', (tx) => tx.update(id, { x: 140 } as Partial<Shape>));
    renderer.invalidate('all');
    settle();
    expect(backend.counters.offscreens).toBeGreaterThan(0);
    expect(backend.counters.offscreens).toBeLessThanOrEqual(6);
    expect(renderer.stats.tilesCached).toBeGreaterThan(total / 2);
  });

  it('load() and page switches drop every tile', () => {
    const { store, backend, renderer } = dense();
    const doc = createEmptyDoc('other');
    store.load(doc);
    renderer.invalidate('all');
    settle();
    expect(renderer.stats.tilesCached).toBe(0);
    expect(backend.counters.closed).toBeGreaterThan(0);
  });

  it("invalidate('static') drops everything, invalidate('all') drops nothing", () => {
    const { backend, renderer } = dense();
    renderer.invalidate('all');
    settle();
    expect(backend.counters.offscreens).toBe(0);
    renderer.invalidate('static');
    settle();
    expect(backend.counters.offscreens).toBeGreaterThan(3);
  });

  it('a theme change drops everything', () => {
    const { backend, renderer, theme } = dense();
    theme.ink = '#eeeeee';
    renderer.invalidate('all');
    settle();
    expect(backend.counters.offscreens).toBeGreaterThan(3);
  });

  it('background changes are drawn per frame, not baked into tiles', () => {
    const { store, backend, renderer } = dense();
    store.setBackground({ ...store.page.background, kind: 'dots' });
    renderer.invalidate('all');
    settle();
    // The doc patch is conservative (drops tiles), but the frame is correct either way.
    expect(renderer.stats.mode).toBe('tiles');
    expect(backend.counters.begins.static).toBeGreaterThan(0);
  });

  it('shapes entering the active set leave the tiles; leaving re-enters them', () => {
    const { backend, renderer, id } = dense();
    renderer.setActive([id]);
    settle();
    const afterEnter = backend.counters.offscreens;
    expect(afterEnter).toBeGreaterThan(0);
    expect(afterEnter).toBeLessThanOrEqual(6);
    backend.reset();
    renderer.setActive([]);
    settle();
    expect(backend.counters.offscreens).toBeGreaterThan(0);
    expect(backend.counters.offscreens).toBeLessThanOrEqual(6);
  });

  it('moving an active shape in the store does not invalidate tiles', () => {
    const { store, backend, renderer, id } = dense();
    renderer.setActive([id]);
    settle();
    backend.reset();
    for (let i = 0; i < 5; i++) {
      store.transact('drag', (tx) => tx.update(id, { x: 100 + i * 10 } as Partial<Shape>));
      renderer.invalidate('all');
      settle();
    }
    expect(backend.counters.offscreens).toBe(0);
  });

  it('invalidateArea drops only overlapping tiles', () => {
    const { backend, renderer } = dense();
    renderer.invalidateArea({ x: 10, y: 10, w: 20, h: 20 });
    settle();
    expect(backend.counters.offscreens).toBeGreaterThan(0);
    expect(backend.counters.offscreens).toBeLessThanOrEqual(6);
  });

  it('a dpr change drops everything', () => {
    const { backend, renderer } = dense();
    renderer.resize(1024, 768, 2);
    settle();
    expect(backend.counters.offscreens).toBeGreaterThan(3);
  });

  it('selection never invalidates tiles (no ShapeUtil reads ctx.selected)', () => {
    const { backend, renderer, id } = dense();
    renderer.setSelected([id]);
    settle();
    expect(backend.counters.offscreens).toBe(0);
    // Guard: flip SELECTION_AFFECTS_TILES in renderer.ts the day this fails.
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'shapes');
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'index.ts') continue;
      expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(/\.selected\b/);
    }
  });
});

describe('renderer: semantic zoom', () => {
  it('far zoom draws tiny shapes as batched proxies, not real geometry', () => {
    const { store, backend, renderer } = makeRig({ tiles: false });
    populate(store, 2000);
    store.setCamera(createCamera(500, 375, 0.002)); // everything is a ~1-2 px speck
    renderer.invalidate('all');
    backend.reset();
    settle();
    const c = backend.counters.calls;
    expect(renderer.stats.proxied + renderer.stats.skipped).toBeGreaterThan(1500);
    expect(c.setTransform ?? 0).toBeLessThan(10);
    // One fill per (colour, alpha) bucket, not per shape.
    expect(c.fill ?? 0).toBeLessThan(40);
  });

  it('close zoom draws full geometry', () => {
    const { store, backend, renderer } = makeRig({ tiles: false });
    populate(store, 50);
    backend.reset();
    renderer.invalidate('all');
    settle();
    expect(backend.counters.calls.setTransform ?? 0).toBeGreaterThanOrEqual(20);
    expect(renderer.stats.proxied).toBe(0);
  });

  it('semantic zoom can be switched off for A/B', () => {
    const { store, backend, renderer } = makeRig({ tiles: false, semanticZoom: false });
    populate(store, 500);
    store.setCamera(createCamera(500, 375, 0.02));
    renderer.invalidate('all');
    backend.reset();
    settle();
    expect(renderer.semanticZoom).toBe(false);
    renderer.setSemanticZoom(true);
    expect(renderer.semanticZoom).toBe(true);
  });

  it('labels turn into bars when zoomed out and text when zoomed in', () => {
    const { store, backend, renderer } = makeRig({ tiles: false });
    store.transact('note', (tx) =>
      tx.add({
        type: 'note',
        x: 0,
        y: 0,
        w: 160,
        h: 160,
        props: { text: 'hello world', font: 'sans', fontSize: 20, bold: false, italic: false, align: 'left', valign: 'top', color: 't:ink' },
      } as never)
    );
    store.setCamera(createCamera(80, 80, 0.4)); // font ~8px: truncated/bar band
    renderer.invalidate('all');
    settle();
    backend.reset();
    store.setCamera(createCamera(80, 80, 0.2)); // font ~4px: bar only
    renderer.invalidate('all');
    settle();
    expect(backend.counters.calls.drawText ?? 0).toBe(0);
    backend.reset();
    store.setCamera(createCamera(80, 80, 2));
    renderer.invalidate('all');
    settle();
    expect(backend.counters.calls.drawText ?? 0).toBeGreaterThan(0);
  });
});

describe('renderer: deep zoom', () => {
  for (const [label, scale, at] of [
    ['1e6 at 1e9', 1e6, 1e9],
    ['1e-6 at origin', 1e-6, 0],
    ['1e6 at origin', 1e6, 0],
  ] as const) {
    it(`renders ${label} with small, finite transforms`, () => {
      const { store, backend, renderer } = makeRig();
      populate(store, 2000);
      store.transact('far', (tx) => tx.add({ type: 'geo', x: at, y: at, w: 400 / Math.max(scale, 1), h: 300 / Math.max(scale, 1) }));
      if (scale > 1) store.transact('huge', (tx) => tx.add({ type: 'geo', x: at - 1e7, y: at - 1e7, w: 2e7, h: 2e7 }));
      store.setCamera(createCamera(at + 0.0001 / scale, at, scale));
      renderer.invalidate('all');
      backend.reset();
      expect(() => settle()).not.toThrow();
      expect(backend.counters.nonFinite).toBe(0);
      // The precision contract: nothing near the float32 danger zone reaches a painter.
      expect(backend.counters.maxTranslate).toBeLessThan(1e6);
    });
  }
});

describe('renderer: stress store smoke', () => {
  it('a 20k board renders and reports tile stats', () => {
    const { store, renderer } = makeRig();
    insertStress(store, { count: 20000 });
    const fit = createCamera(10000, 10000, 0.05);
    store.setCamera(fit);
    renderer.invalidate('all');
    settle();
    expect(renderer.stats.total).toBe(20000);
    expect(renderer.stats.mode).toBe('tiles');
    expect(renderer.stats.visible).toBeGreaterThan(0);
  });
});
