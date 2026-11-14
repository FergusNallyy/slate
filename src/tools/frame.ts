/**
 * Frame tool: drag out a FrameShape, adopting the page's loose shapes it fully
 * contains as its children.
 *
 * Shape x/y are world coordinates (core/types.ts), so reparenting does not move
 * anything: an adopted shape keeps its position and simply gains a `parent`.
 * Only page-root shapes are candidates. Shapes already inside another frame are
 * left where they are.
 */

import type { FrameShape, Rect, Shape } from '@/core/types';
import { rotatedBounds } from '@/core/geometry';
import { createDragOutTool, type Size } from '@/tools/shape';
import type { Tool } from '@/tools/ToolManager';

/** Default frame size for a plain click, in world units. */
export const FRAME_DEFAULT_SIZE: Size = { w: 400, h: 300 };

/** Auto-generated name for the next frame, given how many frames already exist. */
export function nextFrameName(existingFrames: number): string {
  return `Frame ${existingFrames + 1}`;
}

/**
 * IDs of the candidates whose rectangles lie fully inside `frame`. Edges may
 * touch. A shape that straddles the frame edge is not adopted.
 */
export function containedIds(frame: Rect, candidates: readonly { id: string; rect: Rect }[]): string[] {
  const out: string[] = [];
  const right = frame.x + frame.w;
  const bottom = frame.y + frame.h;
  for (const c of candidates) {
    const r = c.rect;
    if (r.x >= frame.x && r.y >= frame.y && r.x + r.w <= right && r.y + r.h <= bottom) {
      out.push(c.id);
    }
  }
  return out;
}

function frameFields(rect: Rect, name: string): Omit<FrameShape, 'id' | 'parent' | 'index'> {
  return {
    type: 'frame',
    name,
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    background: null,
    fill: '#ffffff',
    tidy: 'none',
    liveTidy: false,
    innerCamera: null,
  };
}

export function createFrameTool(): Tool {
  return createDragOutTool({
    id: 'frame',
    cursor: 'crosshair',
    label: 'Draw frame',
    defaultSize: FRAME_DEFAULT_SIZE,
    preview: (rect) => ({ ...frameFields(rect, 'Frame'), id: '__preview__', parent: null, index: '' }),
    create: (editor, tx, rect): Shape => {
      const frameCount = editor.store.ordered().filter((s) => s.type === 'frame').length;
      // Read the candidates before the frame exists, so it is never its own child.
      const candidates = editor.store.childrenOf(null).map((s) => ({
        id: s.id,
        rect: rotatedBounds({ x: s.x, y: s.y, w: s.w, h: s.h }, s.rotation),
      }));
      const frame = tx.add(frameFields(rect, nextFrameName(frameCount)));
      for (const id of containedIds(rect, candidates)) tx.reparent(id, frame.id);
      tx.reorder(frame.id, 'back');
      return frame;
    },
  });
}
