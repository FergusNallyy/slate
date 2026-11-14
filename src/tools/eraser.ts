/**
 * Eraser: object erase and stroke-slice erase.
 *
 * Both modes hit-test the eraser's SWEPT path (every coalesced sample, joined
 * into segments, starting from the previous frame's last sample), so a fast
 * drag cannot tunnel through a shape between frames.
 *
 *  - 'object': shapes touched are collected in a pending set and highlighted
 *    via renderer.setActive(); they are deleted together on pointer-up.
 *  - 'slice': draw strokes are cut live, each frame, so the user sees the ink
 *    part where the eraser passes. Every frame's transaction is 'Erase' with one
 *    shared coalesceKey per gesture, so the whole drag is a single undo.
 *
 * The geometry lives in exported pure functions (sliceStroke etc.) for tests.
 */

import type { DrawShape, InkPoint, Pointer, Rect, Shape, ShapeId, Vec } from '@/core/types';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';
import { distToSegment, rectInflate, segmentIntersectsRect, toWorld } from '@/core/geometry';
import { indexBetween, nanoid } from '@/core/ids';
import { boundsOfPoints, STROKE_WIDTH_WORLD, strokeGeometry } from '@/tools/draw';

export type EraserMode = 'object' | 'slice';

/** Eraser radius in CSS px; converted to world units by current zoom. */
export const ERASER_RADIUS_PX = 8;
/** Runs shorter than this many points are dropped as slivers. */
export const MIN_FRAGMENT_POINTS = 2;

// -- pure maths (exported for tests) ----------------------------------------

/** Consecutive-sample segments. A single sample becomes a degenerate segment. */
export function sweptSegments(samples: readonly Vec[]): Array<[Vec, Vec]> {
  if (samples.length === 0) return [];
  if (samples.length === 1) return [[samples[0] as Vec, samples[0] as Vec]];
  const out: Array<[Vec, Vec]> = [];
  for (let i = 0; i < samples.length - 1; i++) out.push([samples[i] as Vec, samples[i + 1] as Vec]);
  return out;
}

function cross(o: Vec, a: Vec, b: Vec): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/** Proper (or touching) crossing of segments a-b and c-d. */
function crosses(a: Vec, b: Vec, c: Vec, d: Vec): boolean {
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Minimum distance between two segments (0 if they cross). */
export function segmentDistance(a: Vec, b: Vec, c: Vec, d: Vec): number {
  if (crosses(a, b, c, d)) return 0;
  return Math.min(distToSegment(a, c, d), distToSegment(b, c, d), distToSegment(c, a, b), distToSegment(d, a, b));
}

export interface SliceResult {
  /** Surviving runs (>= MIN_FRAGMENT_POINTS points each), in stroke order. */
  runs: InkPoint[][];
  /** False when the eraser touched nothing (runs is then the original stroke). */
  changed: boolean;
}

/**
 * Cut `points` wherever the eraser path (a polyline of centre samples with the
 * given radius) touches it. A point within `radius` of the path is removed; a
 * segment the path crosses is also cut even if both endpoints survive (sparse
 * strokes / fast eraser). Points and path must be in the same space.
 * Surviving points keep their pressure exactly.
 */
export function sliceStroke(points: readonly InkPoint[], path: readonly Vec[], radius: number): SliceResult {
  const segs = sweptSegments(path);
  const n = points.length;
  if (n === 0 || segs.length === 0) return { runs: [points.slice()], changed: false };

  const runs: InkPoint[][] = [];
  let cur: InkPoint[] = [];
  const flush = (): void => {
    if (cur.length >= MIN_FRAGMENT_POINTS) runs.push(cur);
    cur = [];
  };
  let touched = false;

  for (let i = 0; i < n; i++) {
    const pt = points[i] as InkPoint;
    let erased = false;
    for (const [s, t] of segs) {
      if (distToSegment(pt, s, t) <= radius) {
        erased = true;
        break;
      }
    }
    if (erased) {
      touched = true;
      flush();
      continue;
    }
    cur.push(pt);
    if (i < n - 1) {
      const next = points[i + 1] as InkPoint;
      for (const [s, t] of segs) {
        if (segmentDistance(pt, next, s, t) <= radius) {
          touched = true;
          flush();
          break;
        }
      }
    }
  }
  flush();

  if (!touched) return { runs: [points.slice()], changed: false };
  return { runs, changed: true };
}

/** World bounds of a swept path, inflated by the eraser radius. */
export function sweptBounds(path: readonly Vec[], radius: number): Rect {
  return rectInflate(boundsOfPoints(path), radius);
}

/** Does a stroke (points in world space, nominal width) touch the eraser path? */
export function strokeTouched(worldPts: readonly Vec[], path: readonly Vec[], reach: number): boolean {
  const segs = sweptSegments(path);
  if (worldPts.length === 1) {
    const p = worldPts[0] as Vec;
    return segs.some(([s, t]) => distToSegment(p, s, t) <= reach);
  }
  for (let i = 0; i < worldPts.length - 1; i++) {
    const a = worldPts[i] as Vec;
    const b = worldPts[i + 1] as Vec;
    for (const [s, t] of segs) if (segmentDistance(a, b, s, t) <= reach) return true;
  }
  return false;
}

// -- tool --------------------------------------------------------------------

export interface EraserTool extends Tool {
  mode: EraserMode;
  setMode(mode: EraserMode): void;
}

export function createEraserTool(initial: EraserMode = 'object'): EraserTool {
  let mode: EraserMode = initial;
  let active = false;
  let gestureKey = '';
  let last: Vec | null = null;
  const pending = new Set<ShapeId>();

  function radiusWorld(editor: Editor): number {
    const v = editor.renderer.view;
    return ERASER_RADIUS_PX / Math.max(v.scale / (v.dpr || 1), 1e-12);
  }

  function worldPoints(shape: DrawShape): InkPoint[] {
    return shape.points.map((q) => {
      const w = toWorld(shape, q);
      return { x: w.x, y: w.y, p: q.p };
    });
  }

  function candidates(editor: Editor, path: readonly Vec[], r: number): Shape[] {
    const area = sweptBounds(path, r + STROKE_WIDTH_WORLD.xl);
    return editor.hitTestArea(area).filter((s) => !s.locked && !s.hidden);
  }

  function touchedObject(editor: Editor, s: Shape, path: readonly Vec[], r: number): boolean {
    if (s.type === 'draw') {
      const reach = r + STROKE_WIDTH_WORLD[s.style.strokeWidth] / 2;
      const box = rectInflate({ x: s.x, y: s.y, w: s.w, h: s.h }, reach);
      if (!sweptSegments(path).some(([a, b]) => segmentIntersectsRect(a, b, box))) return false;
      return strokeTouched(worldPoints(s), path, reach);
    }
    // Other shapes: walk the swept path in steps no longer than the radius and
    // ask the editor's own hit test, which knows each shape's real geometry.
    const step = Math.max(r, 1e-9);
    for (const [a, b] of sweptSegments(path)) {
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const k = Math.max(1, Math.ceil(len / step));
      for (let i = 0; i <= k; i++) {
        const t = i / k;
        const hit = editor.hitTest({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        if (hit && hit.id === s.id) return true;
      }
    }
    return false;
  }

  function setPending(editor: Editor): void {
    editor.renderer.setActive([...pending]);
  }

  function clearPending(editor: Editor): void {
    if (pending.size > 0) {
      pending.clear();
      editor.renderer.setActive([]);
    }
  }

  function step(editor: Editor, samples: readonly Pointer[]): void {
    const path: Vec[] = [];
    if (last) path.push(last);
    for (const s of samples) path.push(s.world);
    if (path.length === 0) return;
    last = path[path.length - 1] as Vec;

    const r = radiusWorld(editor);
    const shapes = candidates(editor, path, r);

    if (mode === 'object') {
      let grew = false;
      for (const s of shapes) {
        if (pending.has(s.id)) continue;
        if (touchedObject(editor, s, path, r)) {
          pending.add(s.id);
          grew = true;
        }
      }
      if (grew) setPending(editor);
      return;
    }

    // Slice mode: only ink can be sliced; other shapes are left alone.
    const cuts: Array<{ shape: DrawShape; runs: InkPoint[][] }> = [];
    for (const s of shapes) {
      if (s.type !== 'draw') continue;
      const reach = r + STROKE_WIDTH_WORLD[s.style.strokeWidth] / 2;
      const res = sliceStroke(worldPoints(s), path, reach);
      if (res.changed) cuts.push({ shape: s, runs: res.runs });
    }
    if (cuts.length === 0) return;

    editor.store.transact(
      'Erase',
      (tx) => {
        for (const { shape, runs } of cuts) {
          if (runs.length === 0) {
            tx.remove(shape.id);
            continue;
          }
          const geoms = runs.map((run) => strokeGeometry(run));
          const g0 = geoms[0] as ReturnType<typeof strokeGeometry>;
          // First fragment keeps the id (selection / z-order stay stable).
          tx.update(shape.id, { x: g0.x, y: g0.y, w: g0.w, h: g0.h, rotation: 0, points: g0.points } as Partial<Shape>);
          if (geoms.length === 1) continue;
          const sibs = editor.store.childrenOf(shape.parent);
          const at = sibs.findIndex((q) => q.id === shape.id);
          const hi = at >= 0 ? (sibs[at + 1]?.index ?? null) : null;
          let lo = shape.index;
          for (let i = 1; i < geoms.length; i++) {
            const g = geoms[i] as ReturnType<typeof strokeGeometry>;
            const index = indexBetween(lo, hi);
            lo = index;
            tx.add({
              ...shape,
              id: nanoid('s_'),
              index,
              x: g.x,
              y: g.y,
              w: g.w,
              h: g.h,
              rotation: 0,
              points: g.points,
            } as Partial<Shape> & Pick<Shape, 'type'>);
          }
        }
      },
      { coalesceKey: gestureKey },
    );
  }

  function finish(editor: Editor): void {
    if (mode === 'object' && pending.size > 0) {
      const ids = [...pending];
      clearPending(editor);
      editor.store.transact(
        'Erase',
        (tx) => {
          for (const id of ids) if (editor.store.get(id)) tx.remove(id);
        },
        { coalesceKey: gestureKey },
      );
    }
    active = false;
    last = null;
  }

  return {
    id: 'eraser',
    cursor: 'cell',
    oneShot: false,

    get mode() {
      return mode;
    },
    set mode(m: EraserMode) {
      mode = m;
    },
    setMode(m) {
      mode = m;
    },

    onExit(editor) {
      if (active) this.onCancel?.(editor);
    },

    onPointerDown(editor, p) {
      active = true;
      gestureKey = `erase:${nanoid()}`;
      last = null;
      pending.clear();
      step(editor, [p]);
    },

    onPointerMove(editor, p, raw) {
      if (!active) return;
      step(editor, raw.length > 0 ? raw : [p]);
    },

    onPointerUp(editor, p) {
      if (!active) return;
      step(editor, [p]);
      finish(editor);
    },

    onKeyDown(editor, e) {
      if (e.key === 'Escape' && active) {
        this.onCancel?.(editor);
        return true;
      }
      return false;
    },

    /** Object mode: discards pending deletions. Slice mode: already-applied cuts stay (undo reverts them). */
    onCancel(editor) {
      clearPending(editor);
      active = false;
      last = null;
    },
  };
}
