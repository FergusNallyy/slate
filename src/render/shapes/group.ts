/**
 * Group: no visual of its own. Its (x, y, w, h) box is maintained by the store /
 * tools as the union of its children (a util only ever sees its own shape), so
 * bounds is that box. Never hit directly: clicks land on the children and the
 * selection tool promotes them to the group.
 */

import type { GroupShape } from '@/core/types';
import type { ShapeUtil } from '@/render/shapes';
import { basicAnchors, boxResize, paddedBounds } from '@/render/shapes/geo';

export const groupUtil: ShapeUtil<GroupShape> = {
  type: 'group',
  filled: false,
  canEditText: false,

  defaults() {
    return { type: 'group', x: 0, y: 0, w: 1, h: 1, rotation: 0, opacity: 1, locked: false, hidden: false };
  },

  bounds(s) {
    return paddedBounds(s, 0);
  },

  draw() {
    // Intentionally empty.
  },

  hitTest() {
    return false;
  },

  resize(_s, next) {
    return boxResize(next);
  },

  anchors() {
    return basicAnchors();
  },

  toSvg() {
    return '';
  },
};
