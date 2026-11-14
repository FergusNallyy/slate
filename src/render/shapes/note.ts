/** Sticky note. The font shrinks to fit the box (memoised per shape). */

import type { NoteShape, Rect } from '@/core/types';
import type { Painter } from '@/render/backends/types';
import type { ShapeUtil } from '@/render/shapes';
import {
  basicAnchors,
  boxResize,
  defaultText,
  drawLabel,
  paddedBounds,
  svgText,
  textRunOf,
} from '@/render/shapes/geo';

const PAD = 12;
const MIN_FONT = 6;

const fitCache = new Map<string, { sig: string; size: number }>();
const FIT_LIMIT = 6000;

function textBox(s: NoteShape): Rect {
  return { x: PAD, y: PAD, w: Math.max(1, s.w - PAD * 2), h: Math.max(1, s.h - PAD * 2) };
}

/** Largest font size <= props.fontSize whose wrapped text fits the note. */
export function fitNoteFont(s: NoteShape, p: Painter): number {
  const sig = `${s.props.text}|${s.props.font}|${s.props.bold}|${s.props.italic}|${s.w}|${s.h}|${s.props.fontSize}`;
  const hit = fitCache.get(s.id);
  if (hit && hit.sig === sig) return hit.size;
  const box = textBox(s);
  let size = s.props.fontSize;
  if (s.props.text) {
    for (let i = 0; i < 16 && size > MIN_FONT; i++) {
      const m = p.measureText(textRunOf({ ...s.props, fontSize: size }, box.w));
      if (m.h <= box.h && m.w <= box.w + 0.5) break;
      size = Math.max(MIN_FONT, size * 0.92);
    }
  }
  if (!hit && fitCache.size >= FIT_LIMIT) fitCache.clear();
  fitCache.set(s.id, { sig, size });
  return size;
}

export const noteUtil: ShapeUtil<NoteShape> = {
  type: 'note',
  filled: true,
  canEditText: true,

  defaults() {
    return {
      type: 'note',
      x: 0,
      y: 0,
      w: 160,
      h: 160,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      props: defaultText({ align: 'left', valign: 'top', fontSize: 20, font: 'hand' }),
      fill: 't:accent1',
    };
  },

  bounds(s) {
    return paddedBounds(s, 6);
  },

  draw(s, p, ctx) {
    p.save();
    p.setAlpha(s.opacity);
    // Soft drop shadow offset down-right.
    p.setAlpha(s.opacity * 0.14);
    p.beginPath();
    p.roundRect(2, 4, s.w, s.h, 4);
    p.fill(ctx.resolve('t:ink'));
    p.setAlpha(s.opacity);
    p.beginPath();
    p.roundRect(0, 0, s.w, s.h, 4);
    p.fill(ctx.resolve(s.fill));
    if (s.props.text || s.detail) {
      const size = ctx.onScreenPx >= 10 ? fitNoteFont(s, p) : s.props.fontSize;
      drawLabel(p, ctx, s, s.props, textBox(s), s.opacity, size);
    }
    p.restore();
  },

  hitTest(s, local, tol) {
    return local.x >= -tol && local.y >= -tol && local.x <= s.w + tol && local.y <= s.h + tol;
  },

  resize(_s, next) {
    return boxResize(next);
  },

  anchors() {
    return basicAnchors();
  },

  toSvg(s, resolve) {
    return (
      `<g opacity="${s.opacity}"><rect x="0" y="0" width="${s.w}" height="${s.h}" rx="4" fill="${resolve(s.fill)}"/>` +
      svgText(s.props, textBox(s), resolve) +
      '</g>'
    );
  },
};
