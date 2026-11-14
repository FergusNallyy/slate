/**
 * Eyedropper: click a shape to adopt its style as the default for new shapes.
 *
 * The current default style lives in this module as a small store with a
 * subscribe function, so the geo shape tool (and any future tool) can read it
 * without a dependency on the tool itself. The styles panel will own this
 * properly later. Until then, treat `setDefaultStyle` as the only writer.
 */

import type { Shape, ShapeStyle, StyledShape } from '@/core/types';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';

const INITIAL_STYLE: ShapeStyle = {
  stroke: 't:ink',
  fill: 't:transparent',
  fillStyle: 'none',
  strokeWidth: 'm',
  dash: 'solid',
  sketchiness: 0,
};

let current: ShapeStyle = { ...INITIAL_STYLE };
const listeners = new Set<(style: ShapeStyle) => void>();

/** A copy of the style new shapes are created with. Safe to mutate. */
export function getDefaultStyle(): ShapeStyle {
  return { ...current };
}

/** Replace the default style and notify subscribers with a copy. */
export function setDefaultStyle(style: ShapeStyle): void {
  current = { ...style };
  for (const fn of Array.from(listeners)) fn(getDefaultStyle());
}

/** Called with a copy of the new default style on every change. Returns an unsubscribe. */
export function subscribeDefaultStyle(fn: (style: ShapeStyle) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function isStyled(shape: Shape): shape is StyledShape {
  return shape.type === 'geo' || shape.type === 'draw' || shape.type === 'line' || shape.type === 'arrow';
}

export function createEyedropperTool(): Tool {
  return {
    id: 'eyedropper',
    cursor: 'crosshair',
    oneShot: true,

    onPointerUp(editor: Editor, p) {
      const hit = editor.hitTest(p.world);
      if (!hit) {
        editor.toast('Nothing under the pointer');
        return;
      }
      if (!isStyled(hit)) {
        editor.toast('That shape has no style to sample');
        return;
      }
      setDefaultStyle(hit.style);
    },
  };
}
