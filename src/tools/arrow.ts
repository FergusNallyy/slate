/**
 * Arrow / connector tool, plus the rerouting that keeps bound arrows glued to
 * the shapes they connect.
 *
 * Maths lives in layout/route.ts; this file is the gesture, the store writes
 * and the reverse index.
 *
 * Rerouting wiring (director): `rerouteArrowsFor(store, ids)` must be called
 * after any tool moves/resizes/rotates shapes. As a safety net,
 * `installArrowSync(store)` subscribes to the store and does it for EVERY
 * transaction (including undo/redo and other tools), and also detaches
 * terminals from deleted shapes. Installing it once makes per-tool calls
 * redundant (but harmless: unchanged arrows cost no transaction).
 */

import type {
  ArrowShape,
  ArrowTerminal,
  Page,
  Patch,
  Pointer,
  Shape,
  ShapeId,
  ShapeStyle,
  TextProps,
  Vec,
} from '@/core/types';
import type { Store, Mutator } from '@/core/store';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';
import type { Painter } from '@/render/backends/types';
import type { ViewState } from '@/core/types';
import { scaleOf } from '@/core/camera';
import { toLocal } from '@/core/geometry';
import {
  anchorsOf,
  anchorToWorld,
  autoAnchor,
  boxOf,
  isBindable,
  resolveArrow,
  routeBounds,
  type ShapeLookup,
} from '@/layout/route';
import type { ArrowRouting } from '@/core/types';

/** Snap radius to an anchor, in CSS px (converted through the camera scale). */
export const SNAP_PX = 14;
/** Drags shorter than this many CSS px are treated as clicks and ignored. */
export const MIN_DRAG_PX = 4;
/** Extra reach around a shape for counting as "over" it, in CSS px. */
export const HOVER_PX = 6;

const PREVIEW_ID = '__preview_arrow__';
const SELECTION_COLOR = '#4C8DFF';

// ---------------------------------------------------------------------------
// Reverse index: shape id -> arrows bound to it
// ---------------------------------------------------------------------------

interface ArrowIndex {
  map: Map<ShapeId, Set<ShapeId>>;
  dirty: boolean;
  page: Page;
}

const indexes = new WeakMap<Store, ArrowIndex>();

function bindingKey(t: ArrowTerminal | undefined): string {
  return t && t.kind === 'bound' ? t.shape : '';
}

function patchDirtiesIndex(p: Patch): boolean {
  switch (p.op) {
    case 'add':
    case 'remove':
      return p.shape.type === 'arrow';
    case 'update': {
      const b = p.before as Partial<ArrowShape>;
      const a = p.after as Partial<ArrowShape>;
      if (!('start' in a) && !('end' in a)) return false;
      return bindingKey(b.start) !== bindingKey(a.start) || bindingKey(b.end) !== bindingKey(a.end);
    }
    case 'page':
    case 'doc':
      return true;
    default:
      return false;
  }
}

function arrowIndex(store: Store): ArrowIndex {
  let ix = indexes.get(store);
  if (!ix) {
    const fresh: ArrowIndex = { map: new Map(), dirty: true, page: store.page };
    store.subscribe((tx) => {
      if (!fresh.dirty && tx.patches.some(patchDirtiesIndex)) fresh.dirty = true;
    });
    indexes.set(store, fresh);
    ix = fresh;
  }
  if (ix.page !== store.page) {
    ix.page = store.page;
    ix.dirty = true;
  }
  if (ix.dirty) {
    ix.map.clear();
    for (const s of Object.values(store.page.shapes)) {
      if (s.type !== 'arrow') continue;
      for (const t of [s.start, s.end]) {
        if (t.kind !== 'bound') continue;
        let set = ix.map.get(t.shape);
        if (!set) ix.map.set(t.shape, (set = new Set()));
        set.add(s.id);
      }
    }
    ix.dirty = false;
  }
  return ix;
}

/** Arrow ids bound to any of `ids`. */
export function arrowsBoundTo(store: Store, ids: Iterable<ShapeId>): Set<ShapeId> {
  const ix = arrowIndex(store);
  const out = new Set<ShapeId>();
  for (const id of ids) {
    const set = ix.map.get(id);
    if (set) for (const a of set) out.add(a);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rerouting
// ---------------------------------------------------------------------------

function sameVec(a: Vec, b: Vec): boolean {
  return Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;
}

function sameRoute(a: readonly Vec[] | undefined, b: readonly Vec[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameVec(a[i] as Vec, b[i] as Vec)) return false;
  return true;
}

function sameTerminal(a: ArrowTerminal, b: ArrowTerminal): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'point' && b.kind === 'point') return sameVec(a, b);
  if (a.kind === 'bound' && b.kind === 'bound') {
    return a.shape === b.shape && a.auto === b.auto && sameVec(a.anchor, b.anchor);
  }
  return false;
}

/** Compute the patch an arrow needs to be up to date, or null if it already is. */
function arrowUpdate(arrow: ArrowShape, lookup: ShapeLookup): Partial<ArrowShape> | null {
  const r = resolveArrow(arrow, lookup);
  const bb = routeBounds(r.route);
  const patch: Partial<ArrowShape> = {};
  let changed = false;
  if (!sameRoute(arrow.route, r.route)) {
    patch.route = r.route;
    changed = true;
  }
  if (!sameTerminal(arrow.start, r.start)) {
    patch.start = r.start;
    changed = true;
  }
  if (!sameTerminal(arrow.end, r.end)) {
    patch.end = r.end;
    changed = true;
  }
  if (!sameVec(arrow, bb) || Math.abs(arrow.w - bb.w) > 1e-9 || Math.abs(arrow.h - bb.h) > 1e-9) {
    patch.x = bb.x;
    patch.y = bb.y;
    patch.w = bb.w;
    patch.h = bb.h;
    changed = true;
  }
  return changed ? patch : null;
}

export interface RerouteOpts {
  /** Default true: derived data should not spam undo. */
  ephemeral?: boolean;
  label?: string;
}

/**
 * Recompute and write `route` (plus refreshed auto anchors and the arrow's
 * bounding box) for every arrow bound to any of `movedShapeIds`. One
 * transaction, none at all if nothing changed. Returns the arrows updated.
 */
export function rerouteArrowsFor(
  store: Store,
  movedShapeIds: Iterable<ShapeId>,
  opts: RerouteOpts = {},
): ShapeId[] {
  const ids = arrowsBoundTo(store, movedShapeIds);
  if (ids.size === 0) return [];
  const updates: Array<[ShapeId, Partial<ArrowShape>]> = [];
  for (const id of ids) {
    const a = store.get(id);
    if (!a || a.type !== 'arrow') continue;
    const patch = arrowUpdate(a, store);
    if (patch) updates.push([id, patch]);
  }
  if (updates.length === 0) return [];
  store.transact(
    opts.label ?? 'Reroute arrows',
    (tx) => {
      for (const [id, patch] of updates) tx.update(id, patch as Partial<Shape>);
    },
    { ephemeral: opts.ephemeral ?? true },
  );
  return updates.map(([id]) => id);
}

/**
 * Inside the caller's own transaction: turn every terminal bound to a shape in
 * `deletedIds` into a free point at its last known position. Call this BEFORE
 * removing the shapes (or pass `lookup` that still resolves them) so the
 * deletion and the detach undo together. Returns detached arrow ids.
 */
export function detachArrowsFrom(
  store: Store,
  tx: Mutator,
  deletedIds: Iterable<ShapeId>,
  lookup: ShapeLookup = store,
): ShapeId[] {
  const gone = new Set(deletedIds);
  const out: ShapeId[] = [];
  for (const id of arrowsBoundTo(store, gone)) {
    const a = store.get(id);
    if (!a || a.type !== 'arrow' || gone.has(id)) continue;
    const r = resolveArrow(a, lookup);
    const toPoint = (orig: ArrowTerminal, resolved: ArrowTerminal): ArrowTerminal => {
      if (orig.kind !== 'bound' || !gone.has(orig.shape)) return orig;
      const target = lookup.get(orig.shape);
      if (resolved.kind === 'bound' && target) {
        const p = anchorToWorld(target, resolved.anchor);
        return { kind: 'point', x: p.x, y: p.y };
      }
      return resolved.kind === 'point' ? resolved : orig;
    };
    const start = toPoint(a.start, r.start);
    const end = toPoint(a.end, r.end);
    const next: ArrowShape = { ...a, start, end };
    const route = resolveArrow(next, lookup).route;
    const bb = routeBounds(route);
    tx.update(id, { start, end, route, x: bb.x, y: bb.y, w: bb.w, h: bb.h } as Partial<Shape>);
    out.push(id);
  }
  return out;
}

const GEOMETRY_KEYS = ['x', 'y', 'w', 'h', 'rotation'] as const;

/**
 * Subscribe to the store so arrows follow their shapes no matter which tool,
 * command or undo moved them, and so deleting a shape detaches its arrows.
 * All writes are ephemeral. Returns an unsubscribe. Safe to call once at boot.
 */
export function installArrowSync(store: Store): () => void {
  let busy = false;
  return store.subscribe((tx) => {
    if (busy) return;
    const moved = new Set<ShapeId>();
    const removed = new Map<ShapeId, Shape>();
    const fresh: ShapeId[] = [];
    // Classify by the RESULTING STATE, not by the patch op.
    //
    // Undo applies these same patches inverted, so during an undo a 'remove'
    // patch means the shape came BACK and an 'add' patch means it went away.
    // Trusting the op re-detached arrows from a shape that undo had just
    // restored — the binding could never survive an undo of its own delete.
    // Asking the store what actually exists now is correct in both directions.
    for (const p of tx.patches) {
      if (p.op === 'update') {
        if (GEOMETRY_KEYS.some((k) => k in p.after) && store.get(p.id)?.type !== 'arrow') moved.add(p.id);
      } else if (p.op === 'remove') {
        if (store.get(p.shape.id) === undefined) removed.set(p.shape.id, p.shape);
        else moved.add(p.shape.id); // undo re-added it; arrows should re-route
      } else if (p.op === 'add') {
        if (store.get(p.shape.id) === undefined) {
          removed.set(p.shape.id, p.shape); // undo removed it
        } else if (p.shape.type === 'arrow' && !p.shape.route) {
          fresh.push(p.shape.id);
        }
      }
    }
    if (moved.size === 0 && removed.size === 0 && fresh.length === 0) return;
    busy = true;
    try {
      if (removed.size > 0) {
        const lookup: ShapeLookup = { get: (id) => store.get(id) ?? removed.get(id) };
        if (arrowsBoundTo(store, removed.keys()).size > 0) {
          store.transact(
            'Detach arrows',
            (m) => {
              detachArrowsFrom(store, m, removed.keys(), lookup);
            },
            { ephemeral: true },
          );
        }
      }
      if (fresh.length > 0) {
        store.transact(
          'Route arrows',
          (m) => {
            for (const id of fresh) {
              const a = store.get(id);
              if (!a || a.type !== 'arrow') continue;
              const patch = arrowUpdate(a, store);
              if (patch) m.update(id, patch as Partial<Shape>);
            }
          },
          { ephemeral: true },
        );
      }
      if (moved.size > 0) rerouteArrowsFor(store, moved);
    } finally {
      busy = false;
    }
  });
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

interface Hover {
  shape: Shape;
  /** Anchor the cursor snapped to (pins the terminal), or null. */
  snap: Vec | null;
}

function arrowStyle(): ShapeStyle {
  return {
    stroke: 't:ink',
    fill: 't:accent3',
    fillStyle: 'none',
    strokeWidth: 'm',
    dash: 'solid',
    sketchiness: 0,
  };
}

function arrowLabel(): TextProps {
  return {
    text: '',
    font: 'sans',
    fontSize: 18,
    bold: false,
    italic: false,
    align: 'center',
    valign: 'middle',
    color: 't:ink',
  };
}

/** Topmost bindable shape under `world`, including a screen-space margin. */
export function findBindTarget(editor: Editor, world: Vec, ignore: readonly ShapeId[] = []): Shape | null {
  const scale = scaleOf(editor.camera);
  const tol = HOVER_PX / scale;
  const candidates = editor.hitTestArea({ x: world.x - tol, y: world.y - tol, w: tol * 2, h: tol * 2 });
  for (let i = candidates.length - 1; i >= 0; i--) {
    const s = candidates[i] as Shape;
    if (!isBindable(s) || ignore.includes(s.id)) continue;
    const l = toLocal(s, world);
    if (l.x >= -tol && l.y >= -tol && l.x <= s.w + tol && l.y <= s.h + tol) return s;
  }
  return null;
}

/** Nearest anchor of `shape` within SNAP_PX of `world` (px at any zoom), or null. */
export function snapAnchor(shape: Shape, world: Vec, scale: number): Vec | null {
  const limit = SNAP_PX / scale;
  let best: Vec | null = null;
  let bd = limit;
  for (const a of anchorsOf(shape)) {
    const w = anchorToWorld(shape, a);
    const d = Math.hypot(w.x - world.x, w.y - world.y);
    if (d <= bd) {
      bd = d;
      best = a;
    }
  }
  return best;
}

export interface ArrowTool extends Tool {
  routing: ArrowRouting;
}

export function createArrowTool(initialRouting: ArrowRouting = 'straight'): ArrowTool {
  let dragging = false;
  let startScreen: Vec = { x: 0, y: 0 };
  let startTerm: ArrowTerminal | null = null;
  let startHover: Hover | null = null;
  let endHover: Hover | null = null;
  let cursor: Vec = { x: 0, y: 0 };
  let moved = false;

  function hoverAt(editor: Editor, world: Vec): Hover | null {
    const shape = findBindTarget(editor, world);
    if (!shape) return null;
    return { shape, snap: snapAnchor(shape, world, scaleOf(editor.camera)) };
  }

  function terminalFor(h: Hover | null, world: Vec, other: Vec): ArrowTerminal {
    if (!h) return { kind: 'point', x: world.x, y: world.y };
    if (h.snap) return { kind: 'bound', shape: h.shape.id, anchor: h.snap, auto: false };
    return {
      kind: 'bound',
      shape: h.shape.id,
      anchor: autoAnchor(boxOf(h.shape), { x: other.x, y: other.y, w: 0, h: 0, rotation: 0 }),
      auto: true,
    };
  }

  function build(editor: Editor, id: string): ArrowShape | null {
    if (!startTerm) return null;
    const startAt: Vec =
      startTerm.kind === 'point' ? startTerm : anchorToWorld(editor.store.expect(startTerm.shape), startTerm.anchor);
    const end = terminalFor(endHover, cursor, startAt);
    const draft: ArrowShape = {
      id,
      type: 'arrow',
      parent: null,
      index: 'a0',
      x: 0,
      y: 0,
      w: 0,
      h: 0,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      start: startTerm,
      end,
      routing: tool.routing,
      startHead: 'none',
      endHead: 'arrow',
      style: arrowStyle(),
      label: arrowLabel(),
    };
    const r = resolveArrow(draft, editor.store);
    const bb = routeBounds(r.route);
    return { ...draft, start: r.start, end: r.end, route: r.route, x: bb.x, y: bb.y, w: bb.w, h: bb.h };
  }

  function reset(editor: Editor): void {
    dragging = false;
    moved = false;
    startTerm = null;
    startHover = null;
    endHover = null;
    editor.renderer.setPreview([]);
  }

  function refreshPreview(editor: Editor): void {
    const a = build(editor, PREVIEW_ID);
    editor.renderer.setPreview(a ? [a] : []);
  }

  const tool: ArrowTool = {
    id: 'arrow',
    cursor: 'crosshair',
    oneShot: false,
    routing: initialRouting,

    onExit(editor) {
      if (dragging) reset(editor);
    },

    onPointerDown(editor, p) {
      dragging = true;
      moved = false;
      startScreen = p.screen;
      cursor = p.world;
      startHover = hoverAt(editor, p.world);
      endHover = null;
      startTerm = terminalFor(startHover, p.world, p.world);
    },

    onPointerMove(editor, p) {
      cursor = p.world;
      if (!dragging) {
        // Idle: show the binding candidate under the cursor.
        const h = hoverAt(editor, p.world);
        const key = (x: Hover | null): string => (x ? `${x.shape.id}:${x.snap ? `${x.snap.x},${x.snap.y}` : ''}` : '');
        if (key(h) !== key(endHover)) {
          endHover = h;
          editor.renderer.invalidate();
        }
        return;
      }
      if (!moved && Math.hypot(p.screen.x - startScreen.x, p.screen.y - startScreen.y) < MIN_DRAG_PX) return;
      moved = true;
      endHover = hoverAt(editor, p.world);
      // Re-aim an auto start at where the arrow now goes.
      if (startHover && !startHover.snap) startTerm = terminalFor(startHover, startScreen, p.world);
      refreshPreview(editor);
    },

    onPointerUp(editor, p: Pointer) {
      if (!dragging) return;
      cursor = p.world;
      if (!moved) {
        reset(editor);
        return;
      }
      endHover = hoverAt(editor, p.world);
      const arrow = build(editor, '');
      reset(editor);
      if (!arrow) return;
      const { id: _id, index: _index, parent: _parent, ...rest } = arrow;
      let createdId: ShapeId | null = null;
      editor.store.transact('Arrow', (tx) => {
        createdId = tx.add({ ...rest, parent: editor.currentFrame }).id;
      });
      if (createdId) {
        const id: ShapeId = createdId;
        rerouteArrowsFor(editor.store, arrowTargets(editor.store.get(id)));
        editor.selection.set([id]);
      }
    },

    onCancel(editor) {
      reset(editor);
    },

    onKeyDown(editor, e) {
      if (e.key === 'Escape' && dragging) {
        reset(editor);
        return true;
      }
      return false;
    },

    drawOverlay(_editor: Editor, p: Painter, view: ViewState) {
      const h = endHover;
      const shapes: Shape[] = [];
      if (h) shapes.push(h.shape);
      if (dragging && startHover) shapes.push(startHover.shape);
      if (shapes.length === 0) return;
      const toScreen = (w: Vec): Vec => ({
        x: ((w.x - view.originX) * view.scale) / view.dpr,
        y: ((w.y - view.originY) * view.scale) / view.dpr,
      });
      p.setTransform(0, 0, 0, view.dpr);
      for (const s of shapes) {
        // Candidate outline.
        const corners = [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ].map((c) => toScreen(anchorToWorld(s, c)));
        p.beginPath();
        corners.forEach((c, i) => (i === 0 ? p.moveTo(c.x, c.y) : p.lineTo(c.x, c.y)));
        p.closePath();
        p.stroke(SELECTION_COLOR, { width: 2, dash: null, join: 'round' });
        // Anchors.
        const snapped = (h && h.shape.id === s.id ? h.snap : null) ?? null;
        for (const a of anchorsOf(s)) {
          const c = toScreen(anchorToWorld(s, a));
          const isSnap = snapped !== null && Math.abs(snapped.x - a.x) < 1e-9 && Math.abs(snapped.y - a.y) < 1e-9;
          p.beginPath();
          p.arc(c.x, c.y, isSnap ? 6 : 4, 0, Math.PI * 2);
          p.fill(isSnap ? SELECTION_COLOR : '#ffffff');
          p.stroke(SELECTION_COLOR, { width: 1.5, dash: null });
        }
      }
    },
  };
  return tool;
}

function arrowTargets(a: Shape | undefined): ShapeId[] {
  if (!a || a.type !== 'arrow') return [];
  const out: ShapeId[] = [];
  if (a.start.kind === 'bound') out.push(a.start.shape);
  if (a.end.kind === 'bound') out.push(a.end.shape);
  return out;
}

export const arrowTool: ArrowTool = createArrowTool();
