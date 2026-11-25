// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyDoc, createStore } from '@/core/store';
import type { Camera } from '@/core/types';
import type { Editor } from '@/editor';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { createFakeBackend } from '@/render/backends/fake';
import { createRenderer } from '@/render/renderer';
import { installDevGlobals } from './bench-entry';

beforeEach(() => {
  registerAllShapeUtils();
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 1) as unknown as number);
  vi.stubGlobal('cancelAnimationFrame', (h: number) => clearTimeout(h));
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete window.slateDev;
});

function rig() {
  const store = createStore(createEmptyDoc('dev'));
  const renderer = createRenderer({ host: document.createElement('div'), store, backend: createFakeBackend(), resolve: (c) => (c.startsWith('#') ? c : '#445566') });
  renderer.resize(800, 600, 1);
  renderer.start();
  const editor = {
    store,
    renderer,
    vw: 800,
    vh: 600,
    setCamera: (c: Camera) => {
      store.setCamera(c);
      renderer.invalidate('all');
    },
  } as unknown as Editor;
  return { store, renderer, editor };
}

describe('installDevGlobals', () => {
  it('puts slateDev on window and stress/clear work', () => {
    const { store, renderer, editor } = rig();
    const dev = installDevGlobals({ store, renderer, editor });
    expect(window.slateDev).toBe(dev);
    const run = dev.stress(200);
    expect(run.ids).toHaveLength(200);
    expect(store.index.size).toBe(200);
    expect(dev.clear()).toBe(200);
    expect(store.index.size).toBe(0);
    expect(dev.tiles(false)).toBe(false);
    expect(dev.tiles(true)).toBe(true);
  });

  it('bench({compare}) resolves to a report and numbers, then restores state', async () => {
    const { store, renderer, editor } = rig();
    const dev = installDevGlobals({ store, renderer, editor });
    const out = await dev.bench({ count: 300, frames: 24, warmupFrames: 4, compare: true });
    expect(out.results).toHaveLength(2);
    const [off, on] = out.results;
    expect(off?.tiles).toBe(false);
    expect(on?.tiles).toBe(true);
    expect(on?.frameMs.samples).toBeGreaterThan(5);
    expect(on?.frameMs.p99).toBeGreaterThanOrEqual(on?.frameMs.p50 ?? 0);
    expect(on?.tileHitRate).not.toBeNull();
    expect(off?.tileHitRate).toBeNull();
    expect(out.report).toContain('tiles ON');
    expect(out.report).toContain('p99');
    expect(renderer.tilesEnabled).toBe(true);
    expect(store.index.size).toBe(0); // bench cleaned up what it inserted
  }, 20000);
});

describe('slateDev.stress is idempotent', () => {
  it('never stacks coincident shapes (a stale-copy lookalike)', () => {
    const { store, renderer, editor } = rig();
    const dev = installDevGlobals({ store, renderer, editor });
    dev.stress(300);
    dev.stress(300);
    expect(store.index.size).toBe(300);
    // A board that already has content (restored session): new run lands clear of it.
    store.transact('own', (tx) => tx.add({ type: 'geo', x: 0, y: 0, w: 100, h: 100 }));
    dev.stress(100);
    const seen = new Set<string>();
    for (const s of store.ordered()) {
      const k = `${s.type}:${s.x}:${s.y}`;
      expect(seen.has(k)).toBe(false);
      seen.add(k);
    }
  });
});
