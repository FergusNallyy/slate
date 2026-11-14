/**
 * Select tool — click, marquee, move, resize, rotate, duplicate, nudge.
 *
 * The geometry (resize/rotate/marquee/move maths) lives in exported pure
 * functions so it can be unit-tested without a DOM Editor. The tool object at
 * the bottom is thin glue: it routes pointer events into those functions and
 * writes the results through store.transact().
 *
 * Undo model: every frame of a move / resize / rotate gesture is its own
 * transaction sharing ONE coalesceKey, so history merges the whole drag into a
 * single undo entry. (History merges only within COALESCE_MS of the previous
 * frame — a drag that pauses longer than that splits. See report.)
 */

import type { Painter } from '@/render/backends/types';
import type { Pointer, Rect, Shape, ShapeId, Vec, ViewState } from '@/core/types';
import type { Store, Mutator } from '@/core/store';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';
import { scaleOf } from '@/core/camera';
import { detachArrowsFrom } from '@/tools/arrow';
import {
  computeSnap,
  createSnapResult,
  drawSnapOverlay,
  gatherCandidates,
  parentFrameRect,
  visibleGridStep,
  type SnapResult,
} from '@/layout/snap';
import { rectContains, rectIntersects, rotatePoint, snapAngle } from '@/core/geometry';
import {
  HANDLE_PX,
  ROTATE_HANDLE_OFFSET_PX,
  ROTATE_HANDLE_RADIUS_PX,
  drawMarquee,
  drawResizeHandles,
  drawRotateHandle,
  drawSelectionBox,
} from '@/render/overlay';
import type { HandleId } from '@/render/overlay';
import { getShapeUtil, hasShapeUtil } from '@/render/shapes/index';

export type { HandleId };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Smallest width/height a resize may produce. */
export const MIN_SIZE = 1;
/** Rotation snap step when Shift is held. */
export const ROTATE_SNAP = Math.PI / 12; // 15 degrees
/** Screen px the pointer must travel before a press becomes a drag. */
export const DRAG_THRESHOLD_PX = 3;
/** Extra grab slop around handles, in screen px. */
const HANDLE_SLOP_PX = 3;

const HANDLE_ORDER: readonly HandleId[] = ['nw', 'ne', 'se', 'sw', 'n', 'e', 's', 'w'];

// ---------------------------------------------------------------------------
// Pure geometry
// ---------------------------------------------------------------------------

/** Normalised rect spanning two points. */
export function marqueeRect(a: Vec, b: Vec): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

/** Marquee rule: intersect by default, full containment when `contained`. */
export function marqueeMatches(shapeBounds: Rect, area: Rect, contained: boolean): boolean {
  return contained ? rectContains(area, shapeBounds) : rectIntersects(area, shapeBounds);
}

/** World position of each of the 8 handles of a (possibly rotated) box. */
export function handleWorldPositions(box: Rect, rotation: number): Record<HandleId, Vec> {
  const c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const pt = (x: number, y: number): Vec => rotatePoint({ x, y }, c, rotation);
  const l = box.x;
  const r = box.x + box.w;
  const t = box.y;
  const b = box.y + box.h;
  return {
    nw: pt(l, t),
    n: pt(c.x, t),
    ne: pt(r, t),
    w: pt(l, c.y),
    e: pt(r, c.y),
    sw: pt(l, b),
    s: pt(c.x, b),
    se: pt(r, b),
  };
}

/** World position of the rotate handle (floating above the box's top edge). */
export function rotateHandleWorld(box: Rect, rotation: number, offsetWorld: number): Vec {
  const c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  return rotatePoint({ x: c.x, y: box.y - offsetWorld }, c, rotation);
}

export type HandleHit = HandleId | 'rotate';

/** Which handle (if any) is under `world`. `scale` is CSS px per world unit. */
export function hitHandle(box: Rect, rotation: number, world: Vec, scale: number): HandleHit | null {
  const toWorld = 1 / scale;
  const rot = rotateHandleWorld(box, rotation, ROTATE_HANDLE_OFFSET_PX * toWorld);
  const rotTol = (ROTATE_HANDLE_RADIUS_PX + HANDLE_SLOP_PX) * toWorld;
  if (Math.hypot(world.x - rot.x, world.y - rot.y) <= rotTol) return 'rotate';

  const tol = (HANDLE_PX / 2 + HANDLE_SLOP_PX) * toWorld;
  const pos = handleWorldPositions(box, rotation);
  let best: HandleId | null = null;
  let bestD = Infinity;
  for (const id of HANDLE_ORDER) {
    const h = pos[id];
    const d = Math.hypot(world.x - h.x, world.y - h.y);
    if (d <= tol && d < bestD) {
      best = id;
      bestD = d;
    }
  }
  return best;
}

export interface ResizeMods {
  /** Shift: keep the box's aspect ratio. */
  lockAspect: boolean;
  /** Alt: resize about the centre instead of the opposite edge. */
  fromCenter: boolean;
}

/**
 * New box for dragging `handle` of `box` (rotated by `rotation` about its
 * centre) to `world`. The opposite edge/corner (or the centre) stays fixed in
 * world space. Width/height never drop below MIN_SIZE (no flipping).
 */
export function computeResize(
  box: Rect,
  rotation: number,
  handle: HandleId,
  world: Vec,
  mods: ResizeMods,
): Rect {
  const c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  // Work in the box's own unrotated frame about its original centre.
  const p = rotatePoint(world, c, -rotation);
  const hasE = handle.includes('e');
  const hasW = handle.includes('w');
  const hasS = handle.includes('s');
  const hasN = handle.includes('n');
  const left = box.x;
  const right = box.x + box.w;
  const top = box.y;
  const bottom = box.y + box.h;

  let nw = box.w;
  let nh = box.h;
  if (hasE) nw = mods.fromCenter ? 2 * (p.x - c.x) : p.x - left;
  else if (hasW) nw = mods.fromCenter ? 2 * (c.x - p.x) : right - p.x;
  if (hasS) nh = mods.fromCenter ? 2 * (p.y - c.y) : p.y - top;
  else if (hasN) nh = mods.fromCenter ? 2 * (c.y - p.y) : bottom - p.y;
  nw = Math.max(MIN_SIZE, nw);
  nh = Math.max(MIN_SIZE, nh);

  if (mods.lockAspect && box.w > 0 && box.h > 0) {
    const sx = nw / box.w;
    const sy = nh / box.h;
    const horiz = hasE || hasW;
    const vert = hasN || hasS;
    let s = horiz && vert ? Math.max(sx, sy) : horiz ? sx : sy;
    s = Math.max(s, MIN_SIZE / box.w, MIN_SIZE / box.h);
    nw = box.w * s;
    nh = box.h * s;
  }

  let nx: number;
  if (mods.fromCenter || (!hasE && !hasW)) nx = c.x - nw / 2;
  else if (hasE) nx = left;
  else nx = right - nw;
  let ny: number;
  if (mods.fromCenter || (!hasN && !hasS)) ny = c.y - nh / 2;
  else if (hasS) ny = top;
  else ny = bottom - nh;

  // Back to world: the new centre, rotated about the original centre.
  const wc = rotatePoint({ x: nx + nw / 2, y: ny + nh / 2 }, c, rotation);
  return { x: wc.x - nw / 2, y: wc.y - nh / 2, w: nw, h: nh };
}

/**
 * Rotation delta (radians) for a rotate drag. `initialRotation` is the box's
 * rotation at gesture start (0 for a multi-selection); with `snap`, the
 * resulting absolute rotation lands on a 15 degree multiple.
 */
export function computeRotationDelta(
  initialRotation: number,
  startAngle: number,
  currentAngle: number,
  snap: boolean,
): number {
  const raw = currentAngle - startAngle;
  if (!snap) return raw;
  return snapAngle(initialRotation + raw, ROTATE_SNAP, ROTATE_SNAP) - initialRotation;
}

/** Map `r` from inside box `from` to the same relative place inside `to`. */
export function scaleRectInBox(r: Rect, from: Rect, to: Rect): Rect {
  const sx = from.w > 0 ? to.w / from.w : 1;
  const sy = from.h > 0 ? to.h / from.h : 1;
  return {
    x: to.x + (r.x - from.x) * sx,
    y: to.y + (r.y - from.y) * sy,
    w: r.w * sx,
    h: r.h * sy,
  };
}

/** Patch that rotates `shape` by `delta` about `pivot`. */
export function rotateShapePatch(shape: Shape, pivot: Vec, delta: number): Partial<Shape> {
  const c = { x: shape.x + shape.w / 2, y: shape.y + shape.h / 2 };
  const nc = rotatePoint(c, pivot, delta);
  return { x: nc.x - shape.w / 2, y: nc.y - shape.h / 2, rotation: shape.rotation + delta };
}

/** Patch that translates `shape`, including an arrow's free terminals/route. */
export function translatePatch(shape: Shape, dx: number, dy: number): Partial<Shape> {
  const patch: Partial<Shape> = { x: shape.x + dx, y: shape.y + dy };
  if (shape.type === 'arrow') {
    const ap = patch as Partial<typeof shape>;
    if (shape.start.kind === 'point') ap.start = { kind: 'point', x: shape.start.x + dx, y: shape.start.y + dy };
    if (shape.end.kind === 'point') ap.end = { kind: 'point', x: shape.end.x + dx, y: shape.end.y + dy };
    if (shape.route) ap.route = shape.route.map((v) => ({ x: v.x + dx, y: v.y + dy }));
  }
  return patch;
}

/** Patch applying a resize of `shape` to world box `next`, via its ShapeUtil. */
export function resizePatch(shape: Shape, next: Rect, handle: HandleId, lockAspect: boolean): Partial<Shape> {
  const base: Partial<Shape> = { x: next.x, y: next.y, w: next.w, h: next.h };
  if (!hasShapeUtil(shape.type)) return base;
  const util = getShapeUtil(shape.type);
  const extra = util.resize(shape as never, next, { handle, lockAspect, initial: shape }) as Partial<Shape>;
  return Object.assign({}, base, extra) as Partial<Shape>;
}

// ---------------------------------------------------------------------------
// Store operations (testable against a bare Store)
// ---------------------------------------------------------------------------

/** `ids` plus every descendant, de-duplicated, skipping locked roots. */
export function expandMoveSet(store: Store, ids: readonly ShapeId[]): ShapeId[] {
  const out = new Set<ShapeId>();
  for (const id of ids) {
    const s = store.get(id);
    if (!s || s.locked) continue;
    for (const d of store.withDescendants(id)) out.add(d.id);
  }
  return [...out];
}

/** Apply `dx, dy` to shapes captured at gesture start. One coalesced transaction. */
export function applyMove(
  store: Store,
  initials: ReadonlyMap<ShapeId, Shape>,
  dx: number,
  dy: number,
  coalesceKey: string,
  label = 'Move',
): void {
  store.transact(
    label,
    (tx) => {
      for (const [id, s] of initials) tx.update(id, translatePatch(s, dx, dy));
    },
    { coalesceKey },
  );
}

function depthIn(shape: Shape, set: ReadonlySet<ShapeId>, store: Store): number {
  let d = 0;
  let p = shape.parent;
  while (p !== null && set.has(p)) {
    d++;
    p = store.get(p)?.parent ?? null;
  }
  return d;
}

/**
 * Clone `ids` (and descendants) offset by `offset`. Parent links between
 * cloned shapes are remapped; arrow bindings between cloned shapes too.
 * Returns the new ids corresponding to `ids`, in the same order.
 */
export function duplicateShapes(
  store: Store,
  ids: readonly ShapeId[],
  offset: Vec,
  opts: { coalesceKey?: string | null; label?: string } = {},
): ShapeId[] {
  const roots = ids.filter((id) => store.get(id));
  const set = new Set<ShapeId>();
  for (const id of roots) for (const s of store.withDescendants(id)) set.add(s.id);
  const src = store
    .ordered()
    .filter((s) => set.has(s.id))
    .map((s, i) => ({ s, i, d: depthIn(s, set, store) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map((e) => e.s);

  const map = new Map<ShapeId, ShapeId>();
  store.transact(
    opts.label ?? 'Duplicate',
    (tx: Mutator) => {
      for (const s of src) {
        const clone = structuredClone(s) as Partial<Shape> & { type: Shape['type'] };
        delete clone.id;
        delete clone.index;
        Object.assign(clone, translatePatch(s, offset.x, offset.y));
        clone.parent = s.parent !== null ? (map.get(s.parent) ?? s.parent) : null;
        const added = tx.add(clone);
        map.set(s.id, added.id);
      }
      // Re-point arrow bindings that referenced another cloned shape.
      for (const s of src) {
        if (s.type !== 'arrow') continue;
        const nid = map.get(s.id);
        if (!nid) continue;
        const fix: Record<string, unknown> = {};
        for (const key of ['start', 'end'] as const) {
          const t = s[key];
          if (t.kind === 'bound' && map.has(t.shape)) fix[key] = { ...t, shape: map.get(t.shape) as ShapeId };
        }
        if (Object.keys(fix).length) tx.update(nid, fix as Partial<Shape>);
      }
    },
    opts.coalesceKey !== undefined ? { coalesceKey: opts.coalesceKey } : undefined,
  );
  return roots.map((id) => map.get(id) as ShapeId);
}

/** Remove unlocked shapes (and descendants). Returns how many roots were removed. */
export function deleteShapes(store: Store, ids: readonly ShapeId[]): number {
  let n = 0;
  store.transact('Delete', (tx) => {
    const doomed: ShapeId[] = [];
    for (const id of ids) {
      const s = store.get(id);
      if (!s || s.locked) continue;
      doomed.push(id);
    }

    // Detach BEFORE removing, for two reasons. The shapes must still exist so
    // their last known position can be read for the freed terminal; and the
    // detach has to land in THIS transaction. Otherwise the arrow-sync
    // listener does it afterwards in a separate ephemeral transaction, which
    // history never sees — so undoing the delete brings the shape back with
    // its arrows still dangling.
    if (doomed.length > 0) detachArrowsFrom(store, tx, doomed);

    for (const id of doomed) {
      tx.remove(id);
      n++;
    }
  });
  return n;
}

/** Nudge by (dx, dy). Calls share one key so rapid taps are one undo step. */
export function nudgeShapes(store: Store, ids: readonly ShapeId[], dx: number, dy: number): void {
  const set = expandMoveSet(store, ids);
  if (set.length === 0) return;
  store.transact(
    'Nudge',
    (tx) => {
      for (const id of set) {
        const s = store.get(id);
        if (s) tx.update(id, translatePatch(s, dx, dy));
      }
    },
    { coalesceKey: 'nudge' },
  );
}

// ---------------------------------------------------------------------------
// Transform box
// ---------------------------------------------------------------------------

interface TransformBox {
  box: Rect;
  rotation: number;
}

/** Single shape: its own rotated box. Several: their world AABB, unrotated. */
export function transformBoxOf(shapes: readonly Shape[], bounds: Rect | null): TransformBox | null {
  const first = shapes[0];
  if (!first) return null;
  if (shapes.length === 1) {
    return { box: { x: first.x, y: first.y, w: first.w, h: first.h }, rotation: first.rotation };
  }
  return bounds ? { box: bounds, rotation: 0 } : null;
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

type Gesture =
  | { kind: 'idle' }
  | {
      /** Pressed on a shape; becomes a move once the pointer travels. */
      kind: 'press';
      startScreen: Vec;
      startWorld: Vec;
      hit: Shape;
      wasSelected: boolean;
      shift: boolean;
      followLink: boolean;
    }
  | {
      kind: 'move';
      startWorld: Vec;
      initials: Map<ShapeId, Shape>;
      key: string;
      applied: boolean;
      /** Selection bounds at gesture start; snapping works on this one rect. */
      startBox: Rect;
      /**
       * Snap candidates gathered ONCE per drag. Re-gathering every frame would
       * re-query the spatial index and re-filter on the hot path for a set
       * that barely changes mid-drag.
       */
      candidates: Rect[];
      frameRect: Rect | null;
      gridStep: number;
    }
  | {
      kind: 'resize';
      handle: HandleId;
      box: Rect;
      rotation: number;
      grabOffset: Vec;
      initials: Shape[];
      key: string;
      applied: boolean;
    }
  | {
      kind: 'rotate';
      pivot: Vec;
      rotation: number;
      startAngle: number;
      initials: Shape[];
      key: string;
      applied: boolean;
    }
  | {
      kind: 'marquee';
      startScreen: Vec;
      startWorld: Vec;
      curScreen: Vec;
      base: readonly ShapeId[];
      active: boolean;
    };

let gestureCounter = 0;

function sameIds(a: readonly ShapeId[], b: readonly ShapeId[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((id) => s.has(id));
}

function snapshot(shapes: readonly Shape[]): Shape[] {
  return shapes.map((s) => ({ ...s }) as Shape);
}

export function createSelectTool(): Tool {
  let g: Gesture = { kind: 'idle' };

  // Reused across every frame of a drag so snapping allocates nothing on the
  // hot path. `activeSnap` is non-null only while a snap is actually engaged,
  // which is what the overlay keys off.
  const snapScratch: SnapResult = createSnapResult();
  let activeSnap: SnapResult | null = null;

  const unlocked = (editor: Editor): Shape[] => editor.selection.shapes.filter((s) => !s.locked);

  function box(editor: Editor): TransformBox | null {
    return transformBoxOf(editor.selection.shapes, editor.selection.bounds);
  }

  function beginMove(editor: Editor, startWorld: Vec, alt: boolean): void {
    const key = `move:${++gestureCounter}`;
    let ids = unlocked(editor).map((s) => s.id);
    let applied = false;
    if (alt && ids.length) {
      ids = duplicateShapes(editor.store, ids, { x: 0, y: 0 }, { coalesceKey: key, label: 'Duplicate' });
      editor.selection.set(ids);
      applied = true;
    }
    const set = expandMoveSet(editor.store, ids);
    const initials = new Map<ShapeId, Shape>();
    for (const id of set) {
      const s = editor.store.get(id);
      if (s) initials.set(id, { ...s } as Shape);
    }
    editor.renderer.setActive(set);

    let startBox: Rect = { x: startWorld.x, y: startWorld.y, w: 0, h: 0 };
    let first = true;
    for (const s of initials.values()) {
      const b = { x: s.x, y: s.y, w: s.w, h: s.h };
      if (first) {
        startBox = b;
        first = false;
      } else {
        const x = Math.min(startBox.x, b.x);
        const y = Math.min(startBox.y, b.y);
        startBox = {
          x,
          y,
          w: Math.max(startBox.x + startBox.w, b.x + b.w) - x,
          h: Math.max(startBox.y + startBox.h, b.y + b.h) - y,
        };
      }
    }

    const candidates = gatherCandidates(editor, set);
    const frameRect = parentFrameRect(editor, ids);
    const gridStep = visibleGridStep(
      editor.store.page.background,
      editor.renderer.view.scale / (editor.renderer.view.dpr || 1),
    );

    g = { kind: 'move', startWorld, initials, key, applied, startBox, candidates, frameRect, gridStep };
  }

  function endActive(editor: Editor): void {
    activeSnap = null;
    editor.renderer.setActive([]);
    editor.renderer.invalidate('overlay');
  }

  function updateMarquee(editor: Editor, p: Pointer, m: Extract<Gesture, { kind: 'marquee' }>): void {
    m.curScreen = p.screen;
    const dist = Math.hypot(p.screen.x - m.startScreen.x, p.screen.y - m.startScreen.y);
    if (!m.active && dist < DRAG_THRESHOLD_PX) return;
    m.active = true;
    const area = marqueeRect(m.startWorld, p.world);
    let ids = editor.hitTestArea(area, { contained: p.alt }).map((s) => s.id);
    if (!p.alt) {
      // A marquee wholly inside a frame shouldn't grab the frame itself.
      const swallowed = new Set(
        editor.hitTestArea(area).filter((s) => s.type === 'frame' && rectContains(s, area)).map((s) => s.id),
      );
      if (swallowed.size) ids = ids.filter((id) => !swallowed.has(id));
    }
    if (m.base.length) ids = [...new Set([...m.base, ...ids])];
    if (!sameIds(ids, editor.selection.ids)) editor.selection.set(ids);
    editor.renderer.invalidate('overlay');
  }

  function moveFrame(editor: Editor, p: Pointer): void {
    const m = g;
    if (m.kind !== 'move') return;

    let dx = p.world.x - m.startWorld.x;
    let dy = p.world.y - m.startWorld.y;

    // Snap the selection's bounding box, then move everything by the adjusted
    // delta — so a multi-selection keeps its internal layout and the group as
    // a whole lands on the guide.
    const moving: Rect = { x: m.startBox.x + dx, y: m.startBox.y + dy, w: m.startBox.w, h: m.startBox.h };
    const result = computeSnap(
      moving,
      m.candidates,
      {
        scale: scaleOf(editor.camera),
        suspend: p.ctrl || p.meta,
        gridStep: m.gridStep,
        frame: m.frameRect,
      },
      snapScratch,
    );
    dx += result.dx;
    dy += result.dy;
    activeSnap = result.snapX !== null || result.snapY !== null ? result : null;

    applyMove(editor.store, m.initials, dx, dy, m.key);
    m.applied = true;
    editor.renderer.invalidate('overlay');
  }

  function applyResize(editor: Editor, r: Extract<Gesture, { kind: 'resize' }>, p: Pointer): void {
    const world = { x: p.world.x + r.grabOffset.x, y: p.world.y + r.grabOffset.y };
    const next = computeResize(r.box, r.rotation, r.handle, world, { lockAspect: p.shift, fromCenter: p.alt });
    editor.store.transact(
      'Resize',
      (tx) => {
        if (r.initials.length === 1) {
          const s = r.initials[0] as Shape;
          tx.update(s.id, resizePatch(s, next, r.handle, p.shift));
          return;
        }
        for (const s of r.initials) {
          const rect = scaleRectInBox({ x: s.x, y: s.y, w: s.w, h: s.h }, r.box, next);
          tx.update(s.id, resizePatch(s, rect, r.handle, p.shift));
        }
      },
      { coalesceKey: r.key },
    );
    r.applied = true;
  }

  function applyRotate(editor: Editor, r: Extract<Gesture, { kind: 'rotate' }>, p: Pointer): void {
    const cur = Math.atan2(p.world.y - r.pivot.y, p.world.x - r.pivot.x);
    const delta = computeRotationDelta(r.rotation, r.startAngle, cur, p.shift);
    editor.store.transact(
      'Rotate',
      (tx) => {
        for (const s of r.initials) tx.update(s.id, rotateShapePatch(s, r.pivot, delta));
      },
      { coalesceKey: r.key },
    );
    r.applied = true;
  }

  const tool: Tool = {
    id: 'select',
    cursor: 'default',
    oneShot: false,

    onExit(editor) {
      g = { kind: 'idle' };
      endActive(editor);
    },

    onPointerDown(editor, p) {
      const sel = editor.selection;

      // 1. Transform handles take priority over whatever lies beneath them.
      const tb = box(editor);
      if (tb && unlocked(editor).length > 0) {
        const scale = scaleOf(editor.camera);
        const h = hitHandle(tb.box, tb.rotation, p.world, scale);
        if (h === 'rotate') {
          const pivot = { x: tb.box.x + tb.box.w / 2, y: tb.box.y + tb.box.h / 2 };
          g = {
            kind: 'rotate',
            pivot,
            rotation: tb.rotation,
            startAngle: Math.atan2(p.world.y - pivot.y, p.world.x - pivot.x),
            initials: snapshot(unlocked(editor)),
            key: `rotate:${++gestureCounter}`,
            applied: false,
          };
          return;
        }
        if (h) {
          const hp = handleWorldPositions(tb.box, tb.rotation)[h];
          g = {
            kind: 'resize',
            handle: h,
            box: tb.box,
            rotation: tb.rotation,
            grabOffset: { x: hp.x - p.world.x, y: hp.y - p.world.y },
            initials: snapshot(unlocked(editor)),
            key: `resize:${++gestureCounter}`,
            applied: false,
          };
          editor.renderer.setActive(g.initials.map((s) => s.id));
          return;
        }
      }

      // 2. A shape under the pointer.
      const tolerancePx = p.type === 'touch' ? 10 : 4;
      const hit = editor.hitTest(p.world, { tolerancePx });
      if (hit) {
        const wasSelected = sel.has(hit.id);
        const follow = hit.link !== undefined && !p.shift;
        if (!follow) {
          if (p.shift) {
            if (!wasSelected) sel.add([hit.id]);
          } else if (!wasSelected) {
            sel.set([hit.id]);
          }
        }
        g = {
          kind: 'press',
          startScreen: p.screen,
          startWorld: p.world,
          hit,
          wasSelected,
          shift: p.shift,
          followLink: follow,
        };
        return;
      }

      // 3. Empty space: marquee (and clear, unless extending).
      const base = p.shift ? [...sel.ids] : [];
      if (!p.shift && !sel.isEmpty) sel.clear();
      g = { kind: 'marquee', startScreen: p.screen, startWorld: p.world, curScreen: p.screen, base, active: false };
    },

    onPointerMove(editor, p) {
      switch (g.kind) {
        case 'press': {
          const d = Math.hypot(p.screen.x - g.startScreen.x, p.screen.y - g.startScreen.y);
          if (d < DRAG_THRESHOLD_PX) return;
          const press = g;
          // A linked shape that is dragged (not clicked) becomes an ordinary drag.
          if (press.followLink && !editor.selection.has(press.hit.id)) editor.selection.set([press.hit.id]);
          beginMove(editor, press.startWorld, p.alt);
          moveFrame(editor, p);
          return;
        }
        case 'move':
          moveFrame(editor, p);
          return;
        case 'resize':
          applyResize(editor, g, p);
          editor.renderer.invalidate('overlay');
          return;
        case 'rotate':
          applyRotate(editor, g, p);
          editor.renderer.invalidate('overlay');
          return;
        case 'marquee':
          updateMarquee(editor, p, g);
          return;
        default:
          return;
      }
    },

    onPointerUp(editor, p) {
      const done = g;
      g = { kind: 'idle' };
      switch (done.kind) {
        case 'press': {
          // Released without dragging: this was a click.
          if (done.followLink) {
            editor.followLink(done.hit.id);
          } else if (done.shift) {
            if (done.wasSelected) editor.selection.remove([done.hit.id]);
          } else if (editor.selection.ids.length > 1) {
            editor.selection.set([done.hit.id]);
          }
          break;
        }
        case 'move':
        case 'resize':
        case 'rotate':
          endActive(editor);
          break;
        case 'marquee':
          editor.renderer.invalidate('overlay');
          break;
        default:
          break;
      }
      void p;
    },

    onDoubleClick(editor, p) {
      const hit = editor.hitTest(p.world, { tolerancePx: 4 });
      if (!hit) return;
      if (hit.type === 'frame') {
        editor.diveInto(hit.id);
        return;
      }
      if (hasShapeUtil(hit.type) && getShapeUtil(hit.type).canEditText) {
        editor.selection.set([hit.id]);
        // TODO(text agent): hand off to the text tool's editor for `hit`.
        // The text tool should read editor.selection.ids[0] in onEnter and
        // open its editing session on that shape.
        editor.setTool('text');
      }
    },

    onKeyDown(editor, e) {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key;
      if (mod && !e.altKey) {
        if (key === 'a' || key === 'A') {
          editor.selection.selectAll();
          return true;
        }
        if (key === 'd' || key === 'D') {
          if (!editor.selection.isEmpty) {
            const ids = unlocked(editor).map((s) => s.id);
            const created = duplicateShapes(editor.store, ids, { x: 16, y: 16 });
            if (created.length) editor.selection.set(created);
          }
          return true;
        }
        return false;
      }
      if (mod) return false;
      if (key === 'Delete' || key === 'Backspace') {
        if (editor.selection.isEmpty) return false;
        deleteShapes(editor.store, editor.selection.ids);
        editor.selection.clear();
        return true;
      }
      const step = e.shiftKey ? 10 : 1;
      let dx = 0;
      let dy = 0;
      if (key === 'ArrowLeft') dx = -step;
      else if (key === 'ArrowRight') dx = step;
      else if (key === 'ArrowUp') dy = -step;
      else if (key === 'ArrowDown') dy = step;
      else return false;
      if (editor.selection.isEmpty) return false;
      nudgeShapes(editor.store, editor.selection.ids, dx, dy);
      return true;
    },

    onCancel(editor) {
      const cur = g;
      g = { kind: 'idle' };
      switch (cur.kind) {
        case 'move':
        case 'resize':
        case 'rotate':
          // Frames of the gesture merged into one entry; undo restores the
          // pre-drag state (and removes an alt-drag duplicate).
          if (cur.applied) editor.history.undo();
          endActive(editor);
          return;
        case 'marquee':
          editor.selection.set(cur.base);
          editor.renderer.invalidate('overlay');
          return;
        case 'press':
          return;
        default:
          if (!editor.selection.isEmpty) editor.selection.clear();
      }
    },

    drawOverlay(editor: Editor, p: Painter, view: ViewState) {
      const sel = editor.selection;
      if (!sel.isEmpty) {
        const multi = sel.shapes.length > 1;
        if (multi) {
          for (const s of sel.shapes) {
            drawSelectionBox(p, view, { x: s.x, y: s.y, w: s.w, h: s.h }, s.rotation, undefined, 1);
          }
        }
        const tb = box(editor);
        if (tb) {
          drawSelectionBox(p, view, tb.box, tb.rotation);
          const dragging = g.kind === 'move' || g.kind === 'press';
          if (!dragging && sel.shapes.some((s) => !s.locked)) {
            drawResizeHandles(p, view, tb.box, tb.rotation);
            drawRotateHandle(p, view, tb.box, tb.rotation);
          }
        }
      }
      if (g.kind === 'marquee' && g.active) {
        drawMarquee(p, view, marqueeRect(g.startScreen, g.curScreen));
      }
      if (activeSnap && g.kind === 'move') {
        drawSnapOverlay(activeSnap, p, view);
      }
    },
  };
  return tool;
}

export const selectTool: Tool = createSelectTool();
