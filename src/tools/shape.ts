/**
 * Geo shape tool, plus the drag-out gesture it shares with the frame tool.
 *
 * `createDragOutTool` owns the pointer state machine: a press becomes a drag
 * once the pointer has moved CLICK_SLOP_PX on screen, and the drag rectangle is
 * previewed through renderer.setPreview(). Nothing touches the store until
 * pointer-up, when ONE transaction commits the shape. A press that never
 * becomes a drag places a default-sized shape centred on the click, so a click
 * never produces a zero-sized shape.
 *
 * The rectangle maths is pure (rectFromDrag, defaultRectAt) and exported for
 * tests.
 */

import type { GeoKind, GeoShape, Pointer, Rect, Shape, ToolId, Vec } from '@/core/types';
import type { Mutator } from '@/core/store';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';
import { getDefaultStyle } from '@/tools/eyedropper';

export interface Size {
  readonly w: number;
  readonly h: number;
}

export interface DragModifiers {
  readonly shift: boolean;
  readonly alt: boolean;
}

/** Default size of a shape placed by a plain click, in world units. */
export const DEFAULT_SHAPE_SIZE: Size = { w: 160, h: 100 };
/** Screen distance (CSS px) a press must travel before it counts as a drag. */
export const CLICK_SLOP_PX = 4;
/** Smallest width or height a drag can produce, in world units. */
export const MIN_SHAPE_SIZE = 1;

const PREVIEW_ID = '__preview__';

function signOf(v: number): number {
  return v < 0 ? -1 : 1;
}

/**
 * Rectangle spanned by a drag from `start` to `end` in world units.
 *  - Shift makes it a square: the side is the larger of the two drag extents.
 *  - Alt draws from the centre outward: `start` is the centre.
 *  - Either dimension is floored at MIN_SHAPE_SIZE so a drag never yields a
 *    zero-sized shape.
 */
export function rectFromDrag(start: Vec, end: Vec, mods: DragModifiers): Rect {
  let dx = end.x - start.x;
  let dy = end.y - start.y;
  if (mods.shift) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = signOf(dx) * side;
    dy = signOf(dy) * side;
  }
  const k = mods.alt ? 2 : 1;
  const w = Math.max(Math.abs(dx) * k, MIN_SHAPE_SIZE);
  const h = Math.max(Math.abs(dy) * k, MIN_SHAPE_SIZE);
  if (mods.alt) {
    return { x: start.x - w / 2, y: start.y - h / 2, w, h };
  }
  return {
    x: dx < 0 ? start.x - w : start.x,
    y: dy < 0 ? start.y - h : start.y,
    w,
    h,
  };
}

/** Rectangle for a click with no drag: `size` centred on `centre`. Shift gives a square. */
export function defaultRectAt(centre: Vec, shift: boolean, size: Size = DEFAULT_SHAPE_SIZE): Rect {
  const w = shift ? Math.min(size.w, size.h) : size.w;
  const h = shift ? w : size.h;
  return { x: centre.x - w / 2, y: centre.y - h / 2, w, h };
}

export interface DragOutSpec {
  readonly id: ToolId;
  readonly cursor: string;
  /** Undo label, e.g. 'Draw shape'. */
  readonly label: string;
  /** Size used when the press never becomes a drag. */
  readonly defaultSize: Size;
  /** The shape shown while dragging. Never stored. */
  preview(rect: Rect): Shape;
  /** Insert the final shape. Called inside the single committing transaction. */
  create(editor: Editor, tx: Mutator, rect: Rect): Shape;
}

/** Builds a drag-out tool from a spec. The gesture is always one undo step, oneShot. */
export function createDragOutTool(spec: DragOutSpec): Tool {
  let down: Pointer | null = null;
  let dragging = false;

  function clearPreview(editor: Editor): void {
    if (dragging) editor.renderer.setPreview([]);
    dragging = false;
    down = null;
  }

  return {
    id: spec.id,
    cursor: spec.cursor,
    oneShot: true,

    onExit(editor) {
      clearPreview(editor);
    },

    onCancel(editor) {
      clearPreview(editor);
    },

    onPointerDown(_editor, p) {
      down = p;
      dragging = false;
    },

    onPointerMove(editor, p) {
      const start = down;
      if (!start) return;
      if (!dragging) {
        const moved = Math.hypot(p.screen.x - start.screen.x, p.screen.y - start.screen.y);
        if (moved < CLICK_SLOP_PX) return;
        dragging = true;
      }
      editor.renderer.setPreview([spec.preview(rectFromDrag(start.world, p.world, p))]);
    },

    onPointerUp(editor, p) {
      const start = down;
      if (!start) return;
      const wasDragging = dragging;
      clearPreview(editor);
      const rect = wasDragging
        ? rectFromDrag(start.world, p.world, p)
        : defaultRectAt(start.world, p.shift, spec.defaultSize);
      const shape = editor.store.transact(spec.label, (tx) => spec.create(editor, tx, rect));
      editor.selection.set([shape.id]);
    },
  };
}

/** Tool for the geo shape. The kind is a tool option the toolbar can change. */
export interface ShapeTool extends Tool {
  readonly kind: GeoKind;
  setKind(kind: GeoKind): void;
}

/** Empty label props for a new shape. Centred, since shape labels sit in the middle. */
function emptyLabel(): GeoShape['label'] {
  return {
    text: '',
    font: 'sans',
    fontSize: 16,
    bold: false,
    italic: false,
    align: 'center',
    valign: 'middle',
    color: 't:ink',
  };
}

/** Everything a new geo shape needs, except identity and z-order (the store assigns those). */
export function geoFields(rect: Rect, geo: GeoKind): Omit<GeoShape, 'id' | 'parent' | 'index'> {
  return {
    type: 'geo',
    geo,
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    style: getDefaultStyle(),
    label: emptyLabel(),
  };
}

export function createShapeTool(): ShapeTool {
  let kind: GeoKind = 'rect';

  const drag = createDragOutTool({
    id: 'geo',
    cursor: 'crosshair',
    label: 'Draw shape',
    defaultSize: DEFAULT_SHAPE_SIZE,
    preview: (rect) => ({ ...geoFields(rect, kind), id: PREVIEW_ID, parent: null, index: '' }),
    create: (_editor, tx, rect) => tx.add(geoFields(rect, kind)),
  });

  return {
    ...drag,
    get kind() {
      return kind;
    },
    setKind(next) {
      kind = next;
    },
  };
}
