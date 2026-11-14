/**
 * Hand tool: drag to pan. Writes nothing to the document; only the camera moves.
 *
 * panByScreen takes CSS px and divides by the camera scale in float64, so the
 * content tracks the pointer 1:1 at any zoom.
 */

import type { Vec } from '@/core/types';
import { panByScreen } from '@/core/camera';
import type { Tool } from '@/tools/ToolManager';

export function createHandTool(): Tool {
  let last: Vec | null = null;

  return {
    id: 'hand',
    oneShot: false,

    // Read by the ToolManager when it applies the cursor. The manager currently
    // applies it on tool switch only, so the grabbing cursor needs a re-apply
    // after pointer down/up (see the report).
    get cursor(): string {
      return last ? 'grabbing' : 'grab';
    },

    onPointerDown(_editor, p) {
      last = { x: p.screen.x, y: p.screen.y };
    },

    onPointerMove(editor, p) {
      const prev = last;
      if (!prev) return;
      const dx = p.screen.x - prev.x;
      const dy = p.screen.y - prev.y;
      last = { x: p.screen.x, y: p.screen.y };
      if (dx === 0 && dy === 0) return;
      editor.setCamera(panByScreen(editor.camera, editor.vw, editor.vh, dx, dy));
    },

    onPointerUp() {
      last = null;
    },

    onCancel() {
      last = null;
    },
  };
}
