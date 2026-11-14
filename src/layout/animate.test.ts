import { describe, expect, it } from 'vitest';
import { createEmptyDoc, createStore } from '@/core/store';
import type { Store } from '@/core/store';
import { createHistory } from '@/core/history';
import type { History } from '@/core/history';
import type { GeoShape, ShapeId } from '@/core/types';
import {
  animateLayout,
  easeOutCubic,
  instantLayout,
  DEFAULT_LAYOUT_DURATION_MS,
  STAGGER_SPAN_MS,
} from '@/layout/animate';
import type { LayoutMove } from '@/layout/animate';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** Deterministic clock + frame scheduler. Nothing runs until tick() is called. */
function fakeClock() {
  interface Token {
    cb: () => void;
    live: boolean;
  }
  let t = 0;
  let queue: Token[] = [];
  return {
    now: (): number => t,
    raf: (cb: () => void): unknown => {
      const tok: Token = { cb, live: true };
      queue.push(tok);
      return tok;
    },
    caf: (handle: unknown): void => {
      (handle as Token).live = false;
    },
    /** Advance the clock by `ms`, then run one frame for every live request. */
    tick(ms: number): void {
      t += ms;
      const run = queue;
      queue = [];
      for (const tok of run) if (tok.live) tok.cb();
    },
    pending: (): number => queue.filter((tok) => tok.live).length,
  };
}

function setup(positions: Array<{ x: number; y: number; w: number; h: number }>) {
  const store = createStore(createEmptyDoc());
  const history = createHistory(store);
  const ids: ShapeId[] = [];
  store.transact('Add', (tx) => {
    for (const p of positions) {
      ids.push(tx.add({ type: 'geo', x: p.x, y: p.y, w: p.w, h: p.h } as Partial<GeoShape> & { type: 'geo' }).id);
    }
  });
  return { store, history, ids };
}

/** Snapshot of the geometry of every listed shape. */
function geom(store: Store, ids: ShapeId[]) {
  return ids.map((id) => {
    const s = store.expect(id);
    return { x: s.x, y: s.y, w: s.w, h: s.h };
  });
}

/** Count how many times the history reports a change (push, undo, redo, clear). */
function countHistoryNotes(history: History): { count: () => number } {
  let n = 0;
  history.subscribe(() => {
    n += 1;
  });
  return { count: () => n };
}

function runToEnd(clock: ReturnType<typeof fakeClock>): void {
  for (let i = 0; i < 1000 && clock.pending() > 0; i += 1) clock.tick(16);
}

const ORIGINAL = [
  { x: 0, y: 0, w: 50, h: 40 },
  { x: 100, y: 0, w: 50, h: 40 },
  { x: 200, y: 0, w: 50, h: 40 },
];

function movesFor(ids: ShapeId[]): LayoutMove[] {
  return [
    { id: ids[0] as ShapeId, to: { x: 300, y: 300 } },
    { id: ids[1] as ShapeId, to: { x: 400, y: 120, w: 90, h: 70 } },
    { id: ids[2] as ShapeId, to: { x: -50, y: 500 } },
  ];
}

// ---------------------------------------------------------------------------
// The one that matters: exactly one undo entry, and one undo restores everything
// ---------------------------------------------------------------------------

describe('animateLayout undo behaviour', () => {
  it('a complete animation adds exactly one history entry, and one undo restores every shape', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const clock = fakeClock();
    const notes = countHistoryNotes(history);
    const labelBefore = history.undoLabel();

    animateLayout(store, history, movesFor(ids), {
      label: 'Tidy up',
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });
    runToEnd(clock);

    // Positions really moved.
    expect(store.expect(ids[0] as ShapeId).x).toBe(300);

    // Exactly one history change for the whole animation.
    expect(notes.count()).toBe(1);
    expect(history.undoLabel()).toBe('Tidy up');

    // A single undo lands on the ORIGINAL positions, not an intermediate frame,
    // and the entry beneath it is the pre-animation one.
    history.undo();
    expect(geom(store, ids)).toEqual(ORIGINAL);
    expect(history.undoLabel()).toBe(labelBefore);

    // Redo re-applies the final layout.
    history.redo();
    expect(store.expect(ids[0] as ShapeId).x).toBe(300);
    expect(store.expect(ids[1] as ShapeId).w).toBe(90);
  });

  it('cancelled animations also produce exactly one entry, undone in one step', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const clock = fakeClock();
    const notes = countHistoryNotes(history);

    const cancel = animateLayout(store, history, movesFor(ids), {
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });
    clock.tick(100);
    cancel();

    expect(notes.count()).toBe(1);
    history.undo();
    expect(geom(store, ids)).toEqual(ORIGINAL);
  });
});

// ---------------------------------------------------------------------------
// Easing
// ---------------------------------------------------------------------------

describe('easeOutCubic', () => {
  it('has the right endpoints', () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
  });

  it('is monotonically non-decreasing across [0, 1]', () => {
    let prev = easeOutCubic(0);
    for (let i = 1; i <= 200; i += 1) {
      const v = easeOutCubic(i / 200);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  it('clamps out-of-range input', () => {
    expect(easeOutCubic(-1)).toBe(0);
    expect(easeOutCubic(2)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Reduced motion
// ---------------------------------------------------------------------------

describe('reduced motion', () => {
  it('writes final positions immediately, schedules no frames, and is one undo entry', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const clock = fakeClock();
    const notes = countHistoryNotes(history);

    animateLayout(store, history, movesFor(ids), {
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: true,
    });

    expect(clock.pending()).toBe(0);
    expect(store.expect(ids[0] as ShapeId).x).toBe(300);
    expect(notes.count()).toBe(1);

    history.undo();
    expect(geom(store, ids)).toEqual(ORIGINAL);
  });
});

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

describe('cancellation', () => {
  it('lands on the final positions rather than freezing mid-tween', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const clock = fakeClock();

    const cancel = animateLayout(store, history, movesFor(ids), {
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });
    clock.tick(60);
    expect(store.expect(ids[0] as ShapeId).x).not.toBe(300);

    cancel();
    expect(store.expect(ids[0] as ShapeId).x).toBe(300);
    expect(store.expect(ids[1] as ShapeId).w).toBe(90);
    expect(clock.pending()).toBe(0);

    // Cancelling again is a harmless no-op.
    cancel();
    expect(store.expect(ids[0] as ShapeId).x).toBe(300);
  });

  it('a new animation cancels the previous one first, and each gets its own entry', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const clock = fakeClock();
    const notes = countHistoryNotes(history);
    const a = movesFor(ids);
    const b: LayoutMove[] = [{ id: ids[0] as ShapeId, to: { x: 700, y: 10 } }];

    animateLayout(store, history, a, {
      label: 'First',
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });
    clock.tick(80);

    animateLayout(store, history, b, {
      label: 'Second',
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });
    // The first animation was settled synchronously when the second began.
    expect(store.expect(ids[0] as ShapeId).x).toBe(300);
    expect(notes.count()).toBe(1);

    runToEnd(clock);
    expect(store.expect(ids[0] as ShapeId).x).toBe(700);
    expect(notes.count()).toBe(2);

    // Undo steps back through the two animations, not through their frames.
    history.undo();
    expect(store.expect(ids[0] as ShapeId).x).toBe(300);
    history.undo();
    expect(geom(store, ids)).toEqual(ORIGINAL);
  });
});

// ---------------------------------------------------------------------------
// Size interpolation
// ---------------------------------------------------------------------------

describe('w/h interpolation', () => {
  it('interpolates w/h when the move provides them, and leaves them untouched when absent', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const clock = fakeClock();
    const moves: LayoutMove[] = [
      { id: ids[0] as ShapeId, to: { x: 0, y: 0, w: 250, h: 90 } },
      { id: ids[1] as ShapeId, to: { x: 100, y: 0 } },
    ];

    animateLayout(store, history, moves, {
      durationMs: 200,
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });
    clock.tick(100);

    const e = easeOutCubic(100 / 200);
    expect(store.expect(ids[0] as ShapeId).w).toBeCloseTo(50 + (250 - 50) * e, 6);
    expect(store.expect(ids[0] as ShapeId).h).toBeCloseTo(40 + (90 - 40) * e, 6);
    // Absent w/h: the shape keeps its size throughout.
    expect(store.expect(ids[1] as ShapeId).w).toBe(50);
    expect(store.expect(ids[1] as ShapeId).h).toBe(40);

    runToEnd(clock);
    expect(store.expect(ids[0] as ShapeId).w).toBe(250);
    expect(store.expect(ids[1] as ShapeId).w).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// Frame cost and stagger
// ---------------------------------------------------------------------------

describe('frames and stagger', () => {
  it('issues exactly one store transaction per frame', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const clock = fakeClock();
    animateLayout(store, history, movesFor(ids), {
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });

    let txs = 0;
    store.subscribe(() => {
      txs += 1;
    });
    clock.tick(16);
    clock.tick(16);
    expect(txs).toBe(2);
  });

  it('keeps total duration bounded by the stagger span regardless of shape count', () => {
    const positions = Array.from({ length: 200 }, (_, i) => ({ x: i * 10, y: 0, w: 5, h: 5 }));
    const { store, history, ids } = setup(positions);
    const clock = fakeClock();
    const moves: LayoutMove[] = ids.map((id, i) => ({ id, to: { x: i * 10, y: 500 } }));

    animateLayout(store, history, moves, {
      stagger: 'distance',
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });

    const total = DEFAULT_LAYOUT_DURATION_MS + STAGGER_SPAN_MS;
    clock.tick(total - 10);
    expect(clock.pending()).toBe(1);
    clock.tick(10);
    expect(clock.pending()).toBe(0);
    for (const id of ids) expect(store.expect(id).y).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// Instant layout
// ---------------------------------------------------------------------------

describe('instantLayout', () => {
  it('writes final positions immediately as one undo entry', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const notes = countHistoryNotes(history);

    instantLayout(store, history, movesFor(ids), 'Tidy up');

    expect(store.expect(ids[0] as ShapeId).x).toBe(300);
    expect(notes.count()).toBe(1);
    expect(history.undoLabel()).toBe('Tidy up');

    history.undo();
    expect(geom(store, ids)).toEqual(ORIGINAL);
  });
});

// ---------------------------------------------------------------------------
// Robustness
// ---------------------------------------------------------------------------

describe('robustness', () => {
  it('skips a shape removed mid-animation without throwing', () => {
    const { store, history, ids } = setup(ORIGINAL);
    const clock = fakeClock();
    animateLayout(store, history, movesFor(ids), {
      now: clock.now,
      raf: clock.raf,
      caf: clock.caf,
      reducedMotion: false,
    });
    clock.tick(50);
    store.transact('Delete', (tx) => tx.remove(ids[2] as ShapeId));

    expect(() => runToEnd(clock)).not.toThrow();
    expect(store.get(ids[2] as ShapeId)).toBeUndefined();
    expect(store.expect(ids[0] as ShapeId).x).toBe(300);
  });

  it('does nothing and records nothing for an empty move list', () => {
    const { store, history } = setup(ORIGINAL);
    const notes = countHistoryNotes(history);
    animateLayout(store, history, [], { reducedMotion: true });
    expect(notes.count()).toBe(0);
  });
});
