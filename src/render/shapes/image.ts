/**
 * Raster image. Decoded bitmaps are owned by the asset layer; this util pulls
 * them through an injectable provider so it stays free of IO. Until the bitmap
 * is available a neutral placeholder is drawn.
 */

import type { AssetId, ImageShape } from '@/core/types';
import type { ShapeUtil } from '@/render/shapes';
import { basicAnchors, esc, num, paddedBounds } from '@/render/shapes/geo';

/**
 * `targetWidthPx` is the width the image will occupy in DEVICE pixels, so the
 * asset store can hand back an appropriately downsampled mip. Without it every
 * image decodes at full resolution however small it is drawn, which is both
 * wasteful and visibly aliased — the whole point of the mip chain.
 */
export type ImageProvider = (asset: AssetId, targetWidthPx?: number) => ImageBitmap | null;
export type ImageHrefResolver = (asset: AssetId) => string;

let provider: ImageProvider = () => null;
let hrefResolver: ImageHrefResolver = (a) => `assets/${a}`;

/** Wire the asset cache in. The provider should kick off a load on a miss. */
export function setImageProvider(fn: ImageProvider): void {
  provider = fn;
}
/** How export refers to an asset (data URI, relative path...). */
export function setImageHrefResolver(fn: ImageHrefResolver): void {
  hrefResolver = fn;
}

/**
 * The current resolver, so a caller that swaps it temporarily can put the
 * previous one back. SVG export does exactly this; without a getter it could
 * only restore the default, silently clobbering a resolver set by a host app.
 */
export function getImageHrefResolver(): ImageHrefResolver {
  return hrefResolver;
}

export const imageUtil: ShapeUtil<ImageShape> = {
  type: 'image',
  filled: true,
  canEditText: false,

  defaults() {
    return {
      type: 'image',
      x: 0,
      y: 0,
      w: 200,
      h: 150,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      asset: '',
      naturalW: 200,
      naturalH: 150,
      crop: { x: 0, y: 0, w: 1, h: 1 },
    };
  },

  bounds(s) {
    return paddedBounds(s, 0.5);
  },

  draw(s, p, ctx) {
    p.save();
    p.setAlpha(s.opacity);
    const bmp = s.asset ? provider(s.asset, Math.max(1, Math.round(s.w * ctx.view.scale))) : null;
    if (bmp) {
      const c = s.crop;
      p.drawImage(
        bmp,
        { x: 0, y: 0, w: s.w, h: s.h },
        { x: c.x * bmp.width, y: c.y * bmp.height, w: c.w * bmp.width, h: c.h * bmp.height },
      );
    } else {
      const ink = ctx.resolve('t:inkMuted');
      p.beginPath();
      p.rect(0, 0, s.w, s.h);
      p.setAlpha(s.opacity * 0.12);
      p.fill(ink);
      p.setAlpha(s.opacity);
      if (ctx.onScreenPx > 24) {
        const w = Math.max(1, Math.min(s.w, s.h) * 0.01);
        p.beginPath();
        p.rect(0, 0, s.w, s.h);
        p.moveTo(0, 0);
        p.lineTo(s.w, s.h);
        p.moveTo(s.w, 0);
        p.lineTo(0, s.h);
        p.stroke(ink, { width: w });
      }
    }
    p.restore();
  },

  hitTest(s, local, tol) {
    return local.x >= -tol && local.y >= -tol && local.x <= s.w + tol && local.y <= s.h + tol;
  },

  resize(s, next, opts) {
    const init = opts.initial.type === 'image' ? opts.initial : s;
    const corner = opts.handle.length === 2;
    if (!corner && !opts.lockAspect) {
      return { x: next.x, y: next.y, w: Math.max(1, next.w), h: Math.max(1, next.h) };
    }
    const aspect = init.h > 0 && init.w > 0 ? init.w / init.h : 1;
    const w = Math.max(1, next.w);
    const h = Math.max(1, w / aspect);
    const x = opts.handle.includes('w') ? next.x + next.w - w : next.x;
    const y = opts.handle.includes('n') ? next.y + next.h - h : next.y;
    return { x, y, w, h };
  },

  anchors() {
    return basicAnchors();
  },

  toSvg(s) {
    if (!s.asset) return '';
    const c = s.crop;
    const full = c.x === 0 && c.y === 0 && c.w === 1 && c.h === 1;
    const href = esc(hrefResolver(s.asset));
    if (full) {
      return `<image href="${href}" x="0" y="0" width="${num(s.w)}" height="${num(s.h)}" preserveAspectRatio="none" opacity="${s.opacity}"/>`;
    }
    // Cropped: scale the whole image so the crop window fills the box, clip to the box.
    const iw = s.w / c.w;
    const ih = s.h / c.h;
    const id = `clip-${esc(s.id)}`;
    return (
      `<clipPath id="${id}"><rect x="0" y="0" width="${num(s.w)}" height="${num(s.h)}"/></clipPath>` +
      `<image href="${href}" clip-path="url(#${id})" x="${num(-c.x * iw)}" y="${num(-c.y * ih)}" width="${num(iw)}" height="${num(ih)}" preserveAspectRatio="none" opacity="${s.opacity}"/>`
    );
  },
};
