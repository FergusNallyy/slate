/**
 * Text tool. Click empty canvas -> new auto-width text and the overlay editor;
 * click existing text / editable geo -> edit it; drag -> fixed-width wrapping box.
 *
 * New shapes are created lazily at commit (see ui/text-editor.ts#commitText),
 * so cancelling or committing empty text never touches the document.
 */

import type { GeoShape, Pointer, Rect, Shape, TextProps, TextShape, Vec } from '@/core/types';
import { createShapeId } from '@/core/ids';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';
import type { Painter } from '@/render/backends/types';
import { hasShapeUtil, getShapeUtil } from '@/render/shapes/index';
import { commitText, createCanvasMeasurer, openTextEditor } from '@/ui/text-editor';

export const DEFAULT_TEXT_PROPS: TextProps = {
  text: '',
  font: 'sans',
  fontSize: 24,
  bold: false,
  italic: false,
  align: 'left',
  valign: 'top',
  color: 't:ink',
};

/** Pointer travel (CSS px) beyond which a click becomes a drag-to-create. */
export const DRAG_THRESHOLD_PX = 4;
/** Narrowest fixed-width text box a drag can produce (world units). */
export const MIN_FIXED_WIDTH = 24;

/** Rect from two corner points, with a minimum width. */
export function dragBox(a: Vec, b: Vec, minW = MIN_FIXED_WIDTH): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.max(minW, Math.abs(a.x - b.x)), h: Math.abs(a.y - b.y) };
}

export function isDrag(a: Vec, b: Vec, thresholdPx = DRAG_THRESHOLD_PX): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) > thresholdPx;
}

function canEdit(shape: Shape): boolean {
  if (shape.type === 'text' || shape.type === 'note') return true;
  if (shape.type !== 'geo') return false;
  return hasShapeUtil('geo') ? getShapeUtil('geo').canEditText : true;
}

export function createTextTool(): Tool {
  const measure = createCanvasMeasurer();
  let start: Pointer | null = null;
  let cur: Pointer | null = null;

  function editExisting(editor: Editor, shape: Shape): void {
    const isGeo = shape.type === 'geo';
    const props: TextProps = isGeo ? (shape as GeoShape).label : (shape as TextShape).props;
    const autoWidth = shape.type === 'text' ? shape.autoWidth : false;
    openTextEditor({
      editor,
      shapeId: shape.id,
      initialText: props.text,
      props,
      autoWidth,
      worldBox: { x: shape.x, y: shape.y, w: shape.w, h: shape.h, rotation: shape.rotation },
      selectAll: true,
      onCancel: () => undefined,
      onCommit: (text) => {
        commitText(editor.store, { shapeId: shape.id, isNew: false, text, measure });
      },
    });
  }

  function createAt(editor: Editor, box: Rect | null, at: Vec): void {
    const id = createShapeId();
    const autoWidth = box === null;
    const x = box ? box.x : at.x;
    const y = box ? box.y : at.y;
    const w = box ? box.w : 1;
    openTextEditor({
      editor,
      shapeId: id,
      initialText: '',
      props: DEFAULT_TEXT_PROPS,
      autoWidth,
      worldBox: { x, y, w, h: box?.h ?? DEFAULT_TEXT_PROPS.fontSize * 1.25 },
      onCancel: () => undefined,
      onCommit: (text) => {
        commitText(editor.store, {
          shapeId: id,
          isNew: true,
          text,
          measure,
          create: (t) => {
            const props = { ...DEFAULT_TEXT_PROPS, text: t };
            const m = measure(t, props, autoWidth ? null : w);
            return {
              type: 'text',
              parent: editor.currentFrame,
              x,
              y,
              w: autoWidth ? Math.max(1, m.w) : w,
              h: m.h,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              props,
              autoWidth,
            } as Partial<TextShape> & { type: 'text' };
          },
        });
      },
    });
  }

  return {
    id: 'text',
    cursor: 'text',
    oneShot: true,

    onPointerDown(_editor, p) {
      start = p;
      cur = p;
    },
    onPointerMove(editor, p) {
      if (!start) return;
      cur = p;
      editor.renderer.invalidate('overlay');
    },
    onPointerUp(editor, p) {
      const s = start;
      start = null;
      cur = null;
      if (!s) return;
      if (isDrag(s.screen, p.screen)) {
        createAt(editor, dragBox(s.world, p.world), s.world);
        return;
      }
      const hit = editor.hitTest(p.world);
      if (hit && canEdit(hit)) editExisting(editor, hit);
      else createAt(editor, null, p.world);
    },
    onCancel() {
      start = null;
      cur = null;
    },
    drawOverlay(editor, painter: Painter, view) {
      if (!start || !cur || !isDrag(start.screen, cur.screen)) return;
      const b = dragBox(start.world, cur.world);
      painter.save();
      painter.setTransform((b.x - view.originX) * view.scale, (b.y - view.originY) * view.scale, 0, view.scale);
      painter.beginPath();
      painter.rect(0, 0, b.w, b.h);
      painter.stroke(editor.theme.resolve('t:ink'), { width: 1.5 / view.scale, dash: [4 / view.scale, 3 / view.scale] });
      painter.restore();
    },
  };
}
