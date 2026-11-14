/** Free text. With autoWidth the text never wraps and w tracks the content. */

import type { TextShape } from '@/core/types';
import type { ShapeUtil } from '@/render/shapes';
import { basicAnchors, boxResize, defaultText, drawLabel, paddedBounds, svgText } from '@/render/shapes/geo';

const MIN_PX = 5;

export const textUtil: ShapeUtil<TextShape> = {
  type: 'text',
  filled: true,
  canEditText: true,

  defaults() {
    return {
      type: 'text',
      x: 0,
      y: 0,
      w: 100,
      h: 24,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      props: defaultText({ align: 'left', valign: 'top', fontSize: 24 }),
      autoWidth: true,
    };
  },

  bounds(s) {
    return paddedBounds(s, 2);
  },

  draw(s, p, ctx) {
    if (!s.props.text && !s.detail) return;
    p.save();
    p.setAlpha(s.opacity);
    drawLabel(p, ctx, s, s.props, { x: 0, y: 0, w: s.w, h: s.h }, s.opacity, s.props.fontSize, !s.autoWidth, MIN_PX);
    p.restore();
  },

  hitTest(s, local, tol) {
    return local.x >= -tol && local.y >= -tol && local.x <= s.w + tol && local.y <= s.h + tol;
  },

  resize(s, next, opts) {
    const init = opts.initial.type === 'text' ? opts.initial : s;
    const corner = opts.handle.length === 2;
    if (corner) {
      const k = init.w > 0 ? next.w / init.w : 1;
      return {
        ...boxResize(next),
        props: { ...init.props, fontSize: Math.max(4, init.props.fontSize * k) },
      };
    }
    if (opts.handle === 'e' || opts.handle === 'w') return { ...boxResize(next), autoWidth: false };
    return boxResize(next);
  },

  anchors() {
    return basicAnchors();
  },

  toSvg(s, resolve) {
    return `<g opacity="${s.opacity}">${svgText(s.props, { x: 0, y: 0, w: s.w, h: s.h }, resolve)}</g>`;
  },
};
