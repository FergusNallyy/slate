/**
 * Tidy controller — the layer that crosses tidy, graph and animate.
 *
 * Owned by the director, because it is exactly the seam the three Wave 3
 * modules meet at: `tidy` computes layouts, `graph` computes a different kind
 * of layout, `animate` moves shapes there, and arrow-sync reacts to all of it.
 *
 * It provides two things:
 *  1. runTidy() — one entry point the menu, the command palette and the
 *     shortcuts all call, which routes 'graph' to the graph layout and
 *     everything else to the tidy engine, and animates the result.
 *  2. Live mode — opt-in per frame, re-tidying a frame's contents shortly
 *     after you stop editing inside it.
 */

import type { Editor } from '@/editor';
import type { Shape, ShapeId, TidyStrategy } from '@/core/types';
import { applyTidy, describeTidy, type TidyOp, type TidyOptions } from '@/layout/tidy';
import { applyGraphLayout } from '@/layout/graph';
import { animateLayout } from '@/layout/animate';

/** How long after the last edit inside a frame live mode re-tidies it. */
export const LIVE_TIDY_DELAY_MS = 600;

export interface RunTidyResult {
  moved: number;
  label: string;
}

/**
 * Run a tidy operation over `ids` (defaults to the selection) and animate the
 * result into place.
 *
 * Why this computes the layout, undoes it, then re-applies it through the
 * animator: `applyTidy` and `applyGraphLayout` own the layout maths and write
 * directly, while `animateLayout` needs to know the target positions up front
 * so it can tween toward them. Rather than duplicate the maths, we let them
 * write, read the result, restore, and hand the deltas to the animator — which
 * then produces exactly one undo entry. The intermediate write is reverted
 * inside the same tick, so nothing is ever visible in a half-applied state.
 */
export function runTidy(
  editor: Editor,
  op: TidyOp | { kind: 'graph'; direction?: 'TB' | 'BT' | 'LR' | 'RL'; layout?: 'layered' | 'radial' | 'auto' },
  opts: TidyOptions & { animate?: boolean; ids?: readonly ShapeId[] } = {}
): RunTidyResult {
  const { store, history } = editor;
  const ids = opts.ids ?? editor.selection.ids;
  const label = op.kind === 'graph' ? 'Auto-layout' : describeTidy(op);

  if (ids.length === 0) {
    editor.toast('Select something to tidy');
    return { moved: 0, label };
  }

  // Snapshot before, so we can turn "it wrote the result" into "here are the
  // moves" without reimplementing either layout engine.
  const before = new Map<ShapeId, { x: number; y: number; w: number; h: number }>();
  for (const id of collectAffected(store, ids)) {
    const s = store.get(id);
    if (s) before.set(id, { x: s.x, y: s.y, w: s.w, h: s.h });
  }

  const applied =
    op.kind === 'graph'
      ? applyGraphLayout(store, history, ids, {
          direction: op.direction ?? 'TB',
          layout: op.layout ?? 'auto',
        })
      : applyTidy(store, history, ids, op, opts) > 0;

  if (!applied) {
    editor.toast('Already tidy');
    return { moved: 0, label };
  }

  // Read where everything ended up, then put it back.
  const moves: { id: ShapeId; to: { x: number; y: number; w?: number; h?: number } }[] = [];
  for (const [id, from] of before) {
    const s = store.get(id);
    if (!s) continue;
    if (s.x !== from.x || s.y !== from.y || s.w !== from.w || s.h !== from.h) {
      moves.push({ id, to: { x: s.x, y: s.y, w: s.w, h: s.h } });
    }
  }

  if (moves.length === 0) {
    editor.toast('Already tidy');
    return { moved: 0, label };
  }

  // Undo the direct write; the animator re-applies it as one entry.
  history.undo();

  if (opts.animate === false) {
    animateLayout(store, history, moves, { label, reducedMotion: true });
  } else {
    animateLayout(store, history, moves, { label });
  }

  editor.toast(`${label}: ${moves.length} shape${moves.length === 1 ? '' : 's'}`);
  return { moved: moves.length, label };
}

/** `ids` plus every descendant, since moving a frame moves its contents. */
function collectAffected(store: Editor['store'], ids: readonly ShapeId[]): ShapeId[] {
  const out = new Set<ShapeId>();
  const stack = [...ids];
  while (stack.length > 0) {
    const id = stack.pop() as ShapeId;
    if (out.has(id)) continue;
    out.add(id);
    for (const child of store.childrenOf(id)) stack.push(child.id);
  }
  return Array.from(out);
}

// ---------------------------------------------------------------------------
// Live mode
// ---------------------------------------------------------------------------

export interface LiveTidy {
  /** Turn live tidy on or off for one frame. */
  setEnabled(frameId: ShapeId, on: boolean): void;
  isEnabled(frameId: ShapeId): boolean;
  dispose(): void;
}

/**
 * Watches the store and re-tidies frames that have `liveTidy` set, a short
 * while after the last edit inside them.
 *
 * The three suppression rules below are what stop it being infuriating:
 *  - never while a pointer is down, or it fights the drag;
 *  - never while anything inside the frame is selected, or it yanks the shape
 *    you are working on out from under you;
 *  - never in response to its own writes, which would loop.
 */
export function installLiveTidy(editor: Editor): LiveTidy {
  const { store } = editor;
  const timers = new Map<ShapeId, number>();
  let busy = false;
  let pointerDown = false;

  const onDown = (): void => {
    pointerDown = true;
  };
  const onUp = (): void => {
    pointerDown = false;
  };
  editor.host.addEventListener('pointerdown', onDown);
  window.addEventListener('pointerup', onUp);

  /** The nearest frame ancestor of a shape, or null. */
  function frameOf(id: ShapeId): ShapeId | null {
    let cur: ShapeId | null = id;
    const seen = new Set<ShapeId>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const s: Shape | undefined = store.get(cur);
      if (!s) return null;
      if (s.type === 'frame' && s.id !== id) return s.id;
      cur = s.parent;
    }
    return null;
  }

  function schedule(frameId: ShapeId): void {
    const existing = timers.get(frameId);
    if (existing !== undefined) window.clearTimeout(existing);
    timers.set(
      frameId,
      window.setTimeout(() => {
        timers.delete(frameId);
        run(frameId);
      }, LIVE_TIDY_DELAY_MS)
    );
  }

  function run(frameId: ShapeId): void {
    if (pointerDown) {
      schedule(frameId); // still dragging; try again later
      return;
    }
    const frame = store.get(frameId);
    if (!frame || frame.type !== 'frame' || !frame.liveTidy) return;

    const children = store.childrenOf(frameId).filter((s) => !s.locked && !s.hidden);
    if (children.length < 2) return;

    // Never move something the user currently has selected.
    const selected = new Set(editor.selection.ids);
    if (children.some((c) => selected.has(c.id))) return;

    const strategy: TidyStrategy = frame.tidy === 'none' ? 'auto' : frame.tidy;
    busy = true;
    try {
      runTidy(
        editor,
        strategy === 'graph' ? { kind: 'graph' } : { kind: 'tidy', strategy },
        { ids: children.map((c) => c.id), label: 'Live tidy' }
      );
    } finally {
      busy = false;
    }
  }

  const unsubscribe = store.subscribe((tx) => {
    if (busy) return;
    const touched = new Set<ShapeId>();
    for (const p of tx.patches) {
      if (p.op === 'update') touched.add(p.id);
      else if (p.op === 'add' || p.op === 'remove') touched.add(p.shape.id);
    }
    for (const id of touched) {
      const frameId = frameOf(id);
      if (frameId === null) continue;
      const frame = store.get(frameId);
      if (frame && frame.type === 'frame' && frame.liveTidy) schedule(frameId);
    }
  });

  return {
    setEnabled(frameId, on) {
      const frame = store.get(frameId);
      if (!frame || frame.type !== 'frame') return;
      store.transact(on ? 'Enable live tidy' : 'Disable live tidy', (tx) => {
        tx.update(frameId, { liveTidy: on } as Partial<Shape>);
      });
      if (on) schedule(frameId);
    },
    isEnabled(frameId) {
      const frame = store.get(frameId);
      return frame?.type === 'frame' ? frame.liveTidy : false;
    },
    dispose() {
      for (const t of timers.values()) window.clearTimeout(t);
      timers.clear();
      unsubscribe();
      editor.host.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp);
    },
  };
}

// ---------------------------------------------------------------------------
// The menu surface, shared by the Tidy menu, context menu and command palette.
// ---------------------------------------------------------------------------

export interface TidyMenuItem {
  label: string;
  shortcut?: string;
  op: Parameters<typeof runTidy>[1];
  /** Needs at least this many shapes selected to be meaningful. */
  minSelection: number;
}

export const TIDY_MENU: TidyMenuItem[] = [
  { label: 'Tidy up', shortcut: 'Ctrl+Shift+T', op: { kind: 'tidy', strategy: 'auto' }, minSelection: 2 },
  { label: 'Tidy into rows', op: { kind: 'tidy', strategy: 'rows' }, minSelection: 2 },
  { label: 'Tidy into columns', op: { kind: 'tidy', strategy: 'columns' }, minSelection: 2 },
  { label: 'Pack into a grid', op: { kind: 'grid' }, minSelection: 2 },
  { label: 'Auto-layout diagram', shortcut: 'Ctrl+Shift+L', op: { kind: 'graph' }, minSelection: 2 },

  { label: 'Align left', shortcut: 'Alt+A', op: { kind: 'align', edge: 'left' }, minSelection: 2 },
  { label: 'Align centre', op: { kind: 'align', edge: 'centerX' }, minSelection: 2 },
  { label: 'Align right', shortcut: 'Alt+D', op: { kind: 'align', edge: 'right' }, minSelection: 2 },
  { label: 'Align top', shortcut: 'Alt+W', op: { kind: 'align', edge: 'top' }, minSelection: 2 },
  { label: 'Align middle', op: { kind: 'align', edge: 'centerY' }, minSelection: 2 },
  { label: 'Align bottom', shortcut: 'Alt+S', op: { kind: 'align', edge: 'bottom' }, minSelection: 2 },

  {
    label: 'Distribute horizontally',
    shortcut: 'Alt+Shift+H',
    op: { kind: 'distribute', axis: 'horizontal', mode: 'gaps' },
    minSelection: 3,
  },
  {
    label: 'Distribute vertically',
    shortcut: 'Alt+Shift+V',
    op: { kind: 'distribute', axis: 'vertical', mode: 'gaps' },
    minSelection: 3,
  },

  { label: 'Match width', op: { kind: 'match', dim: 'width', target: 'largest' }, minSelection: 2 },
  { label: 'Match height', op: { kind: 'match', dim: 'height', target: 'largest' }, minSelection: 2 },
  { label: 'Match size', op: { kind: 'match', dim: 'both', target: 'largest' }, minSelection: 2 },
];
