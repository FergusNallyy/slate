/**
 * Regression: a shape that moves / is deleted / is reordered / reparented /
 * undone must appear on screen exactly where (and as often as) the document
 * says, in BOTH render paths. "On screen" for the tile path means: drawn
 * directly onto the static layer this frame, or drawn into a tile bitmap that
 * was blitted this frame.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyDoc, createStore, type Store } from '@/core/store';
import { createHistory, type History } from '@/core/history';
import { createCamera } from '@/core/camera';
import type { Shape, ShapeId } from '@/core/types';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { geoUtil } from '@/render/shapes/geo';
import { createFakeBackend, type FakeBackend } from '@/render/backends/fake';
import { createRenderer, type Renderer } from '@/render/renderer';

let rafQueue: Array<(t: number) => void> = [];
let clock = 0;
interface DrawRec {
  id: string;
  x: number;
  y: number;
  target: string;
}
let log: DrawRec[] = [];

beforeEach(() => {
  registerAllShapeUtils();
  rafQueue = [];
  clock = 0;
  log = [];
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => rafQueue.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {
    rafQueue = [];
  });
  const orig = geoUtil.draw.bind(geoUtil);
  vi.spyOn(geoUtil, 'draw').mockImplementation((s, p, c) => {
    log.push({ id: s.id, x: s.x, y: s.y, target: (p as unknown as { target: string }).target });
    orig(s, p, c);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function frames(max = 200): number {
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
  history: History;
  target: ShapeId;
}

/** 'tilesZoomed' = tiles forced on while zoomed in on one shape. */
type Mode = 'direct' | 'tiles' | 'tilesZoomed';

function makeRig(mode: Mode): Rig {
  const store = createStore(createEmptyDoc('r'));
  const history = createHistory(store);
  const backend = createFakeBackend();
  const renderer = createRenderer({
    host: {} as HTMLElement,
    store,
    backend,
    resolve: (c) => (c.startsWith('#') ? c : '#336699'),
    tiles: mode === 'tilesZoomed' ? { directBelow: 0 } : true,
  });
  renderer.resize(1024, 768, 1);
  renderer.start();
  // Wire like main.ts: every store change asks for a frame.
  store.subscribe(() => renderer.invalidate('all'));
  let target = '';
  store.transact('fill', (tx) => {
    for (let i = 0; i < 3000; i++) {
      const s = tx.add({ type: 'geo', geo: 'ellipse', x: (i % 55) * 200, y: Math.floor(i / 55) * 200, w: 120, h: 80 });
      if (i === 1234) target = s.id;
    }
  });
  history.clear();
  // Start from the fit view (dense: tile mode), then, like zoomToShapes, dive in.
  store.setCamera(createCamera(5500, 5500, 0.09));
  renderer.invalidate('all');
  frames();
  expect(renderer.stats.mode).toBe('tiles');
  if (mode !== 'tiles') {
    const t = store.get(target) as Shape;
    store.setCamera(createCamera(t.x + t.w / 2, t.y + t.h / 2, 2));
    renderer.invalidate('all');
    frames();
    expect(renderer.stats.mode).toBe(mode === 'direct' ? 'direct' : 'tiles');
  }
  return { store, backend, renderer, history, target };
}

/** Where `id` is visible this frame (after a fresh frame). */
function onScreen(rig: Rig, id: ShapeId): { x: number; y: number; target: string }[] {
  rig.backend.counters.blits.length = 0;
  const from = log.length;
  rig.renderer.invalidate('all');
  frames();
  const blitted = new Set(rig.backend.counters.blits.map((b) => b.target));
  // Draws made into tiles earlier count only if that tile was blitted now.
  const direct = log.slice(from).filter((d) => d.id === id && d.target === 'static');
  const viaTile = log.filter((d) => d.id === id && d.target.startsWith('tile#') && blitted.has(d.target));
  return [...direct, ...viaTile].map((d) => ({ x: d.x, y: d.y, target: d.target }));
}

function expectAt(rig: Rig, id: ShapeId, mode: Mode, pos: { x: number; y: number } | null): void {
  const seen = onScreen(rig, id);
  if (pos === null) {
    expect(seen).toEqual([]);
    return;
  }
  expect(seen.length).toBeGreaterThanOrEqual(1);
  for (const s of seen) expect({ x: s.x, y: s.y }).toEqual(pos);
  if (mode === 'direct') {
    expect(seen).toHaveLength(1);
    expect(seen[0]?.target).toBe('static');
  }
}

for (const mode of ['direct', 'tiles', 'tilesZoomed'] as const) {
  describe(`no stale or duplicate shapes (${mode} path)`, () => {
    it('move, undo, redo', () => {
      const rig = makeRig(mode);
      const s = rig.store.get(rig.target) as Shape;
      const home = { x: s.x, y: s.y };
      const moved = { x: s.x + 60, y: s.y + 40 };
      expectAt(rig, rig.target, mode, home);

      rig.store.transact('Move', (tx) => tx.update(rig.target, moved as Partial<Shape>));
      expectAt(rig, rig.target, mode, moved);

      rig.history.undo();
      expectAt(rig, rig.target, mode, home);
      rig.history.redo();
      expectAt(rig, rig.target, mode, moved);
    });

    it('delete, undo, redo', () => {
      const rig = makeRig(mode);
      const s = rig.store.get(rig.target) as Shape;
      const home = { x: s.x, y: s.y };
      rig.store.transact('Delete', (tx) => tx.remove(rig.target));
      expectAt(rig, rig.target, mode, null);
      rig.history.undo();
      expectAt(rig, rig.target, mode, home);
      rig.history.redo();
      expectAt(rig, rig.target, mode, null);
    });

    it('reorder (bring to front), undo, redo', () => {
      const rig = makeRig(mode);
      const s = rig.store.get(rig.target) as Shape;
      const home = { x: s.x, y: s.y };
      rig.store.transact('Front', (tx) => tx.reorder(rig.target, 'front'));
      expectAt(rig, rig.target, mode, home);
      rig.history.undo();
      expectAt(rig, rig.target, mode, home);
      rig.history.redo();
      expectAt(rig, rig.target, mode, home);
    });

    it('reparent into a frame, undo, redo', () => {
      const rig = makeRig(mode);
      const s = rig.store.get(rig.target) as Shape;
      const home = { x: s.x, y: s.y };
      const frame = rig.store.transact('Frame', (tx) => tx.add({ type: 'frame', x: s.x - 20, y: s.y - 20, w: 80, h: 60 }));
      rig.store.transact('Reparent', (tx) => tx.reparent(rig.target, frame.id));
      expectAt(rig, rig.target, mode, home);
      rig.history.undo();
      expectAt(rig, rig.target, mode, home);
      rig.history.redo();
      expectAt(rig, rig.target, mode, home);
      // ...and moving it inside the frame afterwards.
      rig.store.transact('Move', (tx) => tx.update(rig.target, { x: s.x + 5, y: s.y + 5 } as Partial<Shape>));
      expectAt(rig, rig.target, mode, { x: s.x + 5, y: s.y + 5 });
    });

    it('page switch hides and restores', () => {
      const rig = makeRig(mode);
      const s = rig.store.get(rig.target) as Shape;
      const home = { x: s.x, y: s.y };
      const firstPage = rig.store.pageId;
      const page2 = rig.store.addPage('Two');
      rig.store.setPage(page2.id);
      expectAt(rig, rig.target, mode, null);
      rig.store.setPage(firstPage);
      expectAt(rig, rig.target, mode, home);
    });
  });
}

describe('no stale shapes while tiles are still filling in (stand-ins, fallbacks)', () => {
  it('move during progressive refinement never shows the old position, in any frame', () => {
    const rig = makeRig('tiles');
    const s = rig.store.get(rig.target) as Shape;
    const home = { x: s.x, y: s.y };
    const moved = { x: s.x + 150, y: s.y + 90 };
    // Re-centre on the target at a different bucket so stand-ins are in play.
    rig.store.setCamera(createCamera(s.x + 60, s.y + 40, 0.13));
    rig.renderer.invalidate('all');
    const seenMoved: boolean[] = [];
    const oneFrame = (): { x: number; y: number }[] => {
      rig.backend.counters.blits.length = 0;
      const from = log.length;
      const q = rafQueue;
      rafQueue = [];
      clock += 16;
      for (const cb of q) cb(clock);
      const blitted = new Set(rig.backend.counters.blits.map((b) => b.target));
      return [
        ...log.slice(from).filter((d) => d.id === rig.target && d.target === 'static'),
        ...log.filter((d) => d.id === rig.target && d.target.startsWith('tile#') && blitted.has(d.target)),
      ].map((d) => ({ x: d.x, y: d.y }));
    };
    oneFrame(); // first frame at the new zoom: stand-ins / fallback, tiles pending
    expect(rig.renderer.stats.tilesPending).toBeGreaterThan(0);
    rig.store.transact('Move', (tx) => tx.update(rig.target, moved as Partial<Shape>));
    let guard = 0;
    while (rafQueue.length > 0 && guard++ < 100) {
      const seen = oneFrame();
      for (const p of seen) expect(p).toEqual(moved);
      seenMoved.push(seen.length > 0);
    }
    expect(seenMoved.some(Boolean)).toBe(true);
    void home;
  });
});

describe('fly-in then move at every phase of the animation', () => {
  it('never composes the old position once the move has committed', () => {
    for (let moveAt = 0; moveAt <= 90; moveAt += 6) {
      log = [];
      const rig = makeRig('tiles');
      const s = rig.store.get(rig.target) as Shape;
      const moved = { x: s.x + 150, y: s.y + 90 };
      const cx = s.x + 60;
      const cy = s.y + 40;
      const frameNow = (): { x: number; y: number }[] => {
        rig.backend.counters.blits.length = 0;
        const from = log.length;
        const q = rafQueue;
        rafQueue = [];
        clock += 16;
        for (const cb of q) cb(clock);
        const blitted = new Set(rig.backend.counters.blits.map((b) => b.target));
        return [
          ...log.slice(from).filter((d) => d.id === rig.target && d.target === 'static'),
          ...log.filter((d) => d.id === rig.target && d.target.startsWith('tile#') && blitted.has(d.target)),
        ].map((d) => ({ x: d.x, y: d.y }));
      };
      let committed = false;
      for (let f = 0; f < 140; f++) {
        const t = Math.min(1, f / 60);
        rig.store.setCamera(createCamera(cx, cy, 0.09 * Math.pow(2 / 0.09, t)));
        rig.renderer.invalidate('all');
        if (f === moveAt) {
          rig.store.transact('Move', (tx) => tx.update(rig.target, moved as Partial<Shape>));
          committed = true;
        }
        const seen = frameNow();
        if (committed) for (const p of seen) expect({ moveAt, f, ...p }).toEqual({ moveAt, f, ...moved });
      }
      // And once settled the shape is on screen at the new position.
      let g = 0;
      while (rafQueue.length > 0 && g++ < 200) frameNow();
      rig.renderer.invalidate('all');
      expect(frameNow().length).toBeGreaterThan(0);
    }
  });
});
