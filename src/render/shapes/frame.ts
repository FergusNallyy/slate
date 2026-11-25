/**
 * Frame: a named container. Draws fill, optional background pattern, border,
 * and its name ABOVE the frame at constant screen size. Children are separate
 * shapes (the renderer owns clipping them to the frame).
 */

import type { FrameShape } from '@/core/types';
import type { Painter } from '@/render/backends/types';
import type { DrawContext, ShapeUtil } from '@/render/shapes';
import { basicAnchors, boxResize, drawTextBox, esc, num, paddedBounds, svgText, textRunOf } from '@/render/shapes/geo';
import { newTextBlend, textBlend } from '@/render/semantic';

const frameBlend = newTextBlend();
/** Detail-tier summary text size, constant on screen (CSS px). */
const DETAIL_PX = 16;
const BORDER = 2;
const NAME_PX = 13;
/** Extra world-space reserved above the frame in bounds() for the name label. */
const NAME_RESERVE = 36;
const MAX_PATTERN_ITEMS = 3000;

function drawBackground(p: Painter, s: FrameShape, ctx: DrawContext): void {
  const bg = s.background;
  if (!bg || bg.kind === 'none' || bg.kind === 'iso' || bg.step <= 0) return;
  const pxPerUnit = ctx.view.scale / ctx.view.dpr;
  let step = bg.step;
  while (step * pxPerUnit < 8) step *= 2; // never denser than 8 css px
  const nx = Math.floor(s.w / step) + 1;
  const ny = Math.floor(s.h / step) + 1;
  if (nx * ny > MAX_PATTERN_ITEMS && bg.kind === 'dots') return;
  if (nx + ny > MAX_PATTERN_ITEMS) return;
  const color = ctx.resolve('t:grid');
  p.save();
  p.setAlpha(Math.min(1, 0.25 + bg.contrast * 0.75) * s.opacity);
  p.beginPath();
  if (bg.kind === 'dots') {
    const r = Math.max(0.8, 1.2 / pxPerUnit);
    for (let i = 0; i < nx; i++) {
      for (let j = 0; j < ny; j++) p.rect(i * step - r / 2, j * step - r / 2, r, r);
    }
    p.fill(color);
  } else {
    if (bg.kind === 'grid') {
      for (let i = 0; i < nx; i++) {
        p.moveTo(i * step, 0);
        p.lineTo(i * step, s.h);
      }
    }
    for (let j = 0; j < ny; j++) {
      p.moveTo(0, j * step);
      p.lineTo(s.w, j * step);
    }
    p.stroke(color, { width: 1 / pxPerUnit });
  }
  p.restore();
}

export const frameUtil: ShapeUtil<FrameShape> = {
  type: 'frame',
  filled: false,
  canEditText: false,

  defaults() {
    return {
      type: 'frame',
      x: 0,
      y: 0,
      w: 400,
      h: 300,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      name: 'Frame',
      background: null,
      fill: 't:surface',
      tidy: 'none',
      liveTidy: false,
      innerCamera: null,
    };
  },

  bounds(s) {
    const b = paddedBounds(s, BORDER / 2 + 0.5);
    // Reserve room above for the name label (its world size depends on zoom).
    return s.name ? { x: b.x, y: b.y - NAME_RESERVE, w: b.w, h: b.h + NAME_RESERVE } : b;
  },

  draw(s, p, ctx) {
    p.save();
    p.setAlpha(s.opacity);
    p.beginPath();
    p.roundRect(0, 0, s.w, s.h, 3);
    p.fill(ctx.resolve(s.fill));
    drawBackground(p, s, ctx);
    p.setAlpha(s.opacity);
    p.beginPath();
    p.roundRect(0, 0, s.w, s.h, 3);
    p.stroke(ctx.resolve('t:inkMuted'), { width: BORDER, join: 'round' });

    if (s.name && ctx.onScreenPx >= 10) {
      const pxToLocal = ctx.view.dpr / ctx.view.scale;
      const size = NAME_PX * pxToLocal;
      let text = s.name;
      const run = textRunOf(
        { text, font: 'sans', fontSize: size, bold: true, italic: false, align: 'left', valign: 'top', color: 't:inkMuted' },
        null,
        text,
      );
      let m = p.measureText(run);
      if (m.w > s.w && s.w > size * 3) {
        // Truncate to the frame width.
        const keep = Math.max(1, Math.floor((text.length * s.w) / m.w) - 1);
        text = text.slice(0, keep) + '…';
        run.text = text;
        m = p.measureText(run);
      }
      p.drawText(run, 0, -(size * 1.35), ctx.resolve('t:inkMuted'));
    }

    // Authored detail tiers: a summary that cross-fades in the frame body as
    // the frame grows on screen (semantic.ts owns the blend, so no popping).
    if (s.detail && s.detail.length > 0 && ctx.onScreenPx >= 24) {
      const tb = textBlend(s, ctx.onScreenPx, frameBlend);
      const pxToLocal = ctx.view.dpr / ctx.view.scale;
      const size = DETAIL_PX * pxToLocal;
      const box = { x: size, y: size, w: Math.max(1, s.w - size * 2), h: Math.max(1, s.h - size * 2) };
      const props = {
        text: '',
        font: 'sans' as const,
        fontSize: size,
        bold: false,
        italic: false,
        align: 'center' as const,
        valign: 'middle' as const,
        color: 't:inkMuted' as const,
      };
      const color = ctx.resolve('t:inkMuted');
      // The frame's own name is the base layer; it already shows above the frame.
      if (tb.fromAlpha > 0 && tb.from && tb.from !== s.name) {
        p.setAlpha(s.opacity * tb.fromAlpha);
        drawTextBox(p, color, props, tb.from, box, size, true);
      }
      if (tb.toAlpha > 0 && tb.to && tb.to !== s.name) {
        p.setAlpha(s.opacity * tb.toAlpha);
        drawTextBox(p, color, props, tb.to, box, size, true);
      }
    }
    p.restore();
  },

  hitTest(s, local, tol) {
    const t = tol + BORDER / 2;
    // Name label strip above the frame.
    if (s.name && local.y < 0 && local.y >= -t * 3.5 && local.x >= -t && local.x <= s.w) return true;
    const outer = local.x >= -t && local.y >= -t && local.x <= s.w + t && local.y <= s.h + t;
    if (!outer) return false;
    return local.x <= t || local.y <= t || local.x >= s.w - t || local.y >= s.h - t;
  },

  resize(_s, next) {
    return boxResize(next);
  },

  anchors() {
    return basicAnchors();
  },

  toSvg(s, resolve) {
    const nameProps = {
      text: s.name,
      font: 'sans' as const,
      fontSize: 14,
      bold: true,
      italic: false,
      align: 'left' as const,
      valign: 'bottom' as const,
      color: 't:inkMuted' as const,
    };
    return (
      `<g opacity="${s.opacity}"><rect x="0" y="0" width="${num(s.w)}" height="${num(s.h)}" rx="3" fill="${esc(resolve(s.fill))}" stroke="${esc(resolve('t:inkMuted'))}" stroke-width="${BORDER}"/>` +
      svgText(nameProps, { x: 0, y: -22, w: s.w, h: 18 }, resolve) +
      '</g>'
    );
  },
};
