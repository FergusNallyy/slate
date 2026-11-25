/**
 * createEditor — the concrete Editor.
 *
 * Owned by the director. This is the integration seam: it owns nothing itself,
 * it wires store, history, renderer, tools, theme, selection and navigation
 * together and implements the operations that cut across all of them.
 *
 * See src/editor.ts for the interface and what each member promises.
 */

import type { Camera, Rect, Shape, ShapeId, ShapeLink, ToolId } from '@/core/types';
import type { Store } from '@/core/store';
import type { History } from '@/core/history';
import type { Renderer } from '@/render/renderer';
import type { ToolManager } from '@/tools/ToolManager';
import type { Theme } from '@/ui/theme';
import type { Editor, NavLevel, Selection } from '@/editor';

import { createCamera, scaleOf, withScale, zoomAt } from '@/core/camera';
import { rectIntersects, rectContains, toLocal } from '@/core/geometry';
import { getShapeUtil, hasShapeUtil } from '@/render/shapes';
import { settlePendingLayout } from '@/layout/animate';
import {
  cameraForBounds,
  createCameraHistory,
  findNearestContent,
  flyTo,
  shapeBounds,
  type CameraHistory,
} from '@/core/navigation';

export interface EditorOpts {
  store: Store;
  history: History;
  renderer: Renderer;
  theme: Theme;
  /** The canvas host; overlays mount into it. */
  host: HTMLElement;
  /** Attached after construction, because ToolManager needs the Editor itself. */
  tools?: ToolManager;
  onToast?: (message: string) => void;
  /**
   * Opens a web/email link outside Slate. Defaults to window.open, which the
   * desktop webview does not route to the system browser, so the app passes
   * the opener plugin here.
   */
  openExternal?: (href: string) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

function createSelection(store: Store, renderer: Renderer): Selection {
  let ids: ShapeId[] = [];
  const listeners = new Set<() => void>();

  const changed = (): void => {
    // Drop ids whose shapes have gone (deleted, or we switched page).
    ids = ids.filter((id) => store.get(id) !== undefined);
    renderer.setSelected(ids);
    // The selection box and handles live on the overlay, so a selection change
    // must repaint it — tools invalidate during their own drags, but nothing
    // else would redraw after a plain click or a programmatic selection.
    renderer.invalidate('overlay');
    for (const fn of Array.from(listeners)) fn();
  };

  // A deleted shape must leave the selection, or handles hang in empty space.
  store.subscribe(() => {
    const before = ids.length;
    ids = ids.filter((id) => store.get(id) !== undefined);
    if (ids.length !== before) changed();
  });

  const shapesOf = (): Shape[] => {
    const out: Shape[] = [];
    for (const id of ids) {
      const s = store.get(id);
      if (s) out.push(s);
    }
    return out;
  };

  return {
    get ids() {
      return ids;
    },
    get shapes() {
      return shapesOf();
    },
    get bounds() {
      const shapes = shapesOf();
      if (shapes.length === 0) return null;
      let acc: Rect | null = null;
      for (const s of shapes) {
        const b = shapeBounds(s);
        acc =
          acc === null
            ? b
            : {
                x: Math.min(acc.x, b.x),
                y: Math.min(acc.y, b.y),
                w: Math.max(acc.x + acc.w, b.x + b.w) - Math.min(acc.x, b.x),
                h: Math.max(acc.y + acc.h, b.y + b.h) - Math.min(acc.y, b.y),
              };
      }
      return acc;
    },
    get rotation() {
      // Only report a shared rotation when every shape agrees; otherwise the
      // transform box is an AABB and reporting one shape's angle would make
      // the handles lie about what a drag will do.
      const shapes = shapesOf();
      if (shapes.length === 0) return 0;
      const first = shapes[0]!.rotation;
      return shapes.every((s) => s.rotation === first) ? first : 0;
    },
    get isEmpty() {
      return ids.length === 0;
    },

    set(next) {
      ids = Array.from(new Set(next));
      changed();
    },
    add(next) {
      const merged = new Set(ids);
      for (const id of next) merged.add(id);
      ids = Array.from(merged);
      changed();
    },
    remove(next) {
      const drop = new Set(next);
      ids = ids.filter((id) => !drop.has(id));
      changed();
    },
    toggle(id) {
      if (ids.includes(id)) ids = ids.filter((x) => x !== id);
      else ids = [...ids, id];
      changed();
    },
    clear() {
      if (ids.length === 0) return;
      ids = [];
      changed();
    },
    selectAll() {
      ids = store
        .ordered()
        .filter((s) => !s.locked && !s.hidden)
        .map((s) => s.id);
      changed();
    },
    has(id) {
      return ids.includes(id);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

export function createEditor(opts: EditorOpts): Editor & { attachTools(tools: ToolManager): void } {
  const { store, history, renderer, theme, host } = opts;
  const selection = createSelection(store, renderer);
  const cameraHistory: CameraHistory = createCameraHistory();
  const reducedMotion =
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let tools: ToolManager | null = opts.tools ?? null;
  let cancelFly: (() => void) | null = null;

  // Index 0 is always the page root; diving pushes, Escape pops.
  const nav: NavLevel[] = [{ frame: null, name: 'Page', camera: store.page.camera }];

  const applyCamera = (cam: Camera): void => {
    store.setCamera(cam);
    renderer.invalidate('all');
  };

  const fly = (to: Camera): void => {
    cancelFly?.();
    cancelFly = flyTo(store.page.camera, to, {
      reducedMotion,
      onFrame: applyCamera,
      onDone: () => {
        cancelFly = null;
      },
    });
  };

  const navEntry = (label: string) => ({
    camera: store.page.camera,
    label,
    pageId: store.pageId,
  });

  /** Shapes visible at the current nav level: the dived frame's subtree, or all. */
  const inScope = (shape: Shape): boolean => {
    const frame = nav[nav.length - 1]!.frame;
    if (frame === null) return true;
    let cur: ShapeId | null = shape.id;
    const seen = new Set<ShapeId>();
    while (cur !== null && !seen.has(cur)) {
      if (cur === frame) return true;
      seen.add(cur);
      cur = store.get(cur)?.parent ?? null;
    }
    return false;
  };

  const hitBuffer: ShapeId[] = [];

  const editor: Editor & { attachTools(tools: ToolManager): void } = {
    store,
    history,
    renderer,
    theme,
    selection,
    cameraHistory,
    host,

    get tools() {
      if (!tools) throw new Error('Editor.tools accessed before attachTools()');
      return tools;
    },
    attachTools(t: ToolManager) {
      tools = t;
    },

    get vw() {
      return renderer.view.vw;
    },
    get vh() {
      return renderer.view.vh;
    },

    // -- camera ----------------------------------------------------------
    get camera() {
      return store.page.camera;
    },
    setCamera(cam, o = {}) {
      if (o.animate) fly(cam);
      else applyCamera(cam);
    },
    zoomTo(scale, anchor) {
      const { vw, vh } = renderer.view;
      const a = anchor ?? { x: vw / 2, y: vh / 2 };
      const current = scaleOf(store.page.camera);
      applyCamera(zoomAt(store.page.camera, vw, vh, a, scale / current));
    },
    zoomToFit(padding = 64) {
      const all = store.ordered().filter(inScope);
      if (all.length === 0) return;
      let acc = shapeBounds(all[0]!);
      for (const s of all) {
        const b = shapeBounds(s);
        acc = {
          x: Math.min(acc.x, b.x),
          y: Math.min(acc.y, b.y),
          w: Math.max(acc.x + acc.w, b.x + b.w) - Math.min(acc.x, b.x),
          h: Math.max(acc.y + acc.h, b.y + b.h) - Math.min(acc.y, b.y),
        };
      }
      editor.jumpTo(cameraForBounds(acc, renderer.view.vw, renderer.view.vh), 'Fit');
      void padding;
    },
    zoomToSelection(padding = 64) {
      const b = selection.bounds;
      if (!b) return;
      void padding;
      editor.jumpTo(cameraForBounds(b, renderer.view.vw, renderer.view.vh), 'Selection');
    },
    zoomToShapes(ids, padding = 64) {
      void padding;
      const shapes = ids.map((id) => store.get(id)).filter((s): s is Shape => s !== undefined);
      if (shapes.length === 0) return;
      let acc = shapeBounds(shapes[0]!);
      for (const s of shapes) {
        const b = shapeBounds(s);
        acc = {
          x: Math.min(acc.x, b.x),
          y: Math.min(acc.y, b.y),
          w: Math.max(acc.x + acc.w, b.x + b.w) - Math.min(acc.x, b.x),
          h: Math.max(acc.y + acc.h, b.y + b.h) - Math.min(acc.y, b.y),
        };
      }
      editor.jumpTo(cameraForBounds(acc, renderer.view.vw, renderer.view.vh), 'Shapes');
    },
    resetZoom() {
      const cam = store.page.camera;
      applyCamera(withScale(cam, 1));
    },

    // -- not getting lost -------------------------------------------------
    canGoBack: () => cameraHistory.canBack(),
    canGoForward: () => cameraHistory.canForward(),

    goBack() {
      const restored = cameraHistory.back(navEntry('Here'));
      if (!restored) return;
      if (restored.pageId !== store.pageId) store.setPage(restored.pageId);
      fly(restored.camera);
    },
    goForward() {
      const restored = cameraHistory.forward(navEntry('Here'));
      if (!restored) return;
      if (restored.pageId !== store.pageId) store.setPage(restored.pageId);
      fly(restored.camera);
    },

    findNearestWork(o = {}) {
      const { vw, vh } = renderer.view;
      const found = findNearestContent(store, store.page.camera, vw, vh, o);
      if (!found) {
        editor.toast('Nothing on this page yet');
        return false;
      }
      cameraHistory.push(navEntry('Before Find work'));
      selection.set(found.ids);
      fly(cameraForBounds(found.bounds, vw, vh));
      editor.toast(`Found ${found.ids.length} shape${found.ids.length === 1 ? '' : 's'}`);
      return true;
    },

    followLink(id) {
      const shape = store.get(id);
      const link = shape?.link;
      if (!shape || !link) return;

      if (link.kind === 'url') {
        // Opening something external is the user's decision, never ours.
        if (window.confirm(`Open this link?\n\n${link.href}`)) {
          const href = link.href;
          const open = opts.openExternal ?? ((h: string) => void window.open(h, '_blank', 'noopener,noreferrer'));
          Promise.resolve()
            .then(() => open(href))
            .catch(() => editor.toast('Could not open that link'));
        }
        return;
      }
      if (link.kind === 'page') {
        cameraHistory.push(navEntry('Before link'));
        store.setPage(link.target);
        renderer.invalidate('all');
        return;
      }
      if (link.kind === 'frame') {
        cameraHistory.push(navEntry('Before link'));
        editor.diveInto(link.target);
        return;
      }
      const target = store.get(link.target);
      if (!target) {
        editor.toast('That link points at something that no longer exists');
        return;
      }
      cameraHistory.push(navEntry('Before link'));
      selection.set([target.id]);
      fly(cameraForBounds(shapeBounds(target), renderer.view.vw, renderer.view.vh));
    },

    setLink(id: ShapeId, link: ShapeLink | null) {
      store.transact(link ? 'Add link' : 'Remove link', (tx) => {
        tx.update(id, { link: link ?? undefined } as Partial<Shape>);
      });
    },

    jumpTo(camera, label) {
      cameraHistory.push(navEntry(label));
      fly(camera);
    },

    // -- frame diving ------------------------------------------------------
    get nav() {
      return nav;
    },
    get currentFrame() {
      return nav[nav.length - 1]!.frame;
    },

    diveInto(frameId) {
      const frame = store.get(frameId);
      if (!frame || frame.type !== 'frame') return;
      // Remember where we were so popping restores it.
      nav[nav.length - 1]!.camera = store.page.camera;
      nav.push({ frame: frameId, name: frame.name || 'Frame', camera: store.page.camera });
      selection.clear();
      const target =
        frame.innerCamera ?? cameraForBounds(shapeBounds(frame), renderer.view.vw, renderer.view.vh);
      fly(target);
      renderer.invalidate('all');
    },

    popLevel() {
      if (nav.length <= 1) return;
      const leaving = nav.pop()!;
      // Persist the camera inside the frame we are leaving, so diving back in
      // returns you to where you were working rather than refitting.
      if (leaving.frame !== null) {
        const f = store.get(leaving.frame);
        if (f && f.type === 'frame') {
          store.transact('Frame camera', (tx) => {
            tx.update(leaving.frame as ShapeId, { innerCamera: store.page.camera } as Partial<Shape>);
          });
        }
      }
      selection.clear();
      fly(nav[nav.length - 1]!.camera);
      renderer.invalidate('all');
    },

    goToLevel(depth) {
      while (nav.length - 1 > depth) editor.popLevel();
    },

    // -- misc --------------------------------------------------------------
    setTool(id: ToolId) {
      tools?.setTool(id);
    },

    hitTest(world, o = {}) {
      const tolerancePx = o.tolerancePx ?? 6;
      const ignore = new Set(o.ignore ?? []);
      const scale = scaleOf(store.page.camera);
      const tolerance = tolerancePx / scale;

      hitBuffer.length = 0;
      store.index.query(
        { x: world.x - tolerance, y: world.y - tolerance, w: tolerance * 2, h: tolerance * 2 },
        hitBuffer
      );

      let best: Shape | null = null;
      for (const id of hitBuffer) {
        if (ignore.has(id)) continue;
        const shape = store.get(id);
        if (!shape || shape.hidden || shape.locked || !inScope(shape)) continue;
        // The index over-reports (cell granularity, plus an overflow set of
        // oversized shapes returned by every query), so the exact test is ours.
        if (!hasShapeUtil(shape.type)) {
          const b = shapeBounds(shape);
          if (world.x < b.x || world.x > b.x + b.w || world.y < b.y || world.y > b.y + b.h) continue;
        } else {
          const local = toLocal(shape, world);
          if (!getShapeUtil(shape.type).hitTest(shape as never, local, tolerance)) continue;
        }
        // Topmost wins: fractional indices sort as strings.
        if (best === null || shape.index > best.index) best = shape;
      }
      return best;
    },

    hitTestArea(area, o = {}) {
      hitBuffer.length = 0;
      store.index.query(area, hitBuffer);
      const out: Shape[] = [];
      for (const id of hitBuffer) {
        const shape = store.get(id);
        if (!shape || shape.hidden || shape.locked || !inScope(shape)) continue;
        const b = shapeBounds(shape);
        // Exact test again — see hitTest.
        if (o.contained ? !rectContains(area, b) : !rectIntersects(area, b)) continue;
        out.push(shape);
      }
      out.sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
      return out;
    },

    batch(label, fn) {
      return history.batch(label, fn);
    },

    undo() {
      // A layout animation writes its history entry only when it settles, so
      // undoing mid-flight would skip past the operation and undo whatever
      // came before it. Settle first; then undo means what the user expects.
      settlePendingLayout(store);
      history.undo();
      renderer.invalidate('all');
    },

    redo() {
      settlePendingLayout(store);
      history.redo();
      renderer.invalidate('all');
    },

    toast(message) {
      opts.onToast?.(message);
    },

    dispose() {
      cancelFly?.();
      tools?.detach();
    },
  };

  return editor;
}

/** Re-exported so main.ts can build a default camera without extra imports. */
export { createCamera };
