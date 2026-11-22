/**
 * Semantic zoom — pure decision logic.
 *
 * Zooming in should REVEAL (more text, more detail) and zooming out should
 * SIMPLIFY (placeholders, flat proxies) instead of degrading into illegible
 * noise. Everything here is a pure function of plain values: no DOM, no canvas,
 * no clock, no randomness. The renderer and shape utils own all drawing.
 *
 * Units. "px" always means CSS px of the shape's ON-SCREEN HEIGHT, i.e. exactly
 * `DrawContext.onScreenPx`. "Camera scale" means `scaleOf(camera)` (CSS px per
 * world unit, NOT multiplied by dpr), so `onScreenPx = shape.h * cameraScale`.
 *
 * Hot-path functions (blendTiers, textBlend, labelMode, lodFor, proxyStyle) are
 * allocation-free when given an `out` object, do no string building, and cost
 * one or two linear passes over a handful of tiers.
 */

import type { Color, DetailTier, Shape } from '@/core/types';
import { MAX_SCALE } from '@/core/camera';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/**
 * Cross-fade band, as a FRACTION of the tier's minPx. A tier is invisible at
 * minPx and fully opaque at minPx * (1 + FADE_BAND).
 *
 * Why 0.25: zoom is multiplicative, so the band is relative, not absolute px.
 * A 1.25x change is about two mouse-wheel notches (a notch is ~1.1x) and about a
 * third of an octave of pinch: wide enough that a continuous gesture visibly
 * dissolves one tier into the next (no pop), narrow enough that the old tier
 * does not linger ghosting under the new one. The ramp deliberately STARTS at
 * the threshold, not centred on it, so "shown once the shape reaches minPx" in
 * the DetailTier contract stays true (nothing is visible before minPx).
 * (shapes/geo.ts#activeDetail currently centres a 0.8x..1.2x band; this
 * supersedes it.)
 */
export const FADE_BAND = 0.25;

/** Below this font size (CSS px) glyphs are noise; nothing is worth drawing. */
export const LABEL_NONE_FONT_PX = 2;
/**
 * Below this font size text is not reliably readable, so a grey bar is drawn
 * instead. 7px is about the smallest size at which sans-serif body text is still
 * decodable on a 1x display; under it, rasterising glyphs costs real time and
 * conveys less than a bar does.
 */
export const LABEL_LEGIBLE_FONT_PX = 7;
/**
 * From legible up to this size, text that does not fit on one line is truncated
 * with an ellipsis rather than wrapped: a wrapped paragraph of 7-11px text is a
 * grey smudge, one clean line carries the same information for a fraction of
 * the glyph runs. At or above it, full wrapped text is drawn.
 */
export const LABEL_FULL_FONT_PX = 11;
/** Average glyph advance as a fraction of the font size (proportional sans). */
export const AVG_CHAR_EM = 0.55;

/** Below this (max dimension, CSS px) a shape is not drawn at all. */
export const LOD_SKIP_PX = 0.4;
/** The skip->proxy edge fades in over this many px, so shapes do not pop in. */
export const LOD_SKIP_FADE_PX = 0.4;
/**
 * Below this a stroke-only shape (draw/line/arrow) draws as a flat proxy. Kept
 * at the renderer's existing 1.5px: a stroke has no area to summarise, and its
 * bbox proxy is already a lie, so it should not be stretched further.
 */
export const LOD_PROXY_STROKE_PX = 1.5;
/**
 * Below this an area shape (geo/note/frame/text/image/group) draws as a flat
 * proxy. At 3px a rounded rect, an ellipse and a rect are indistinguishable, a
 * 1px outline is the whole shape, and a stroke+fill+label pass is wasted work.
 */
export const LOD_PROXY_AREA_PX = 3;

export const LOD_SKIP = 0;
export const LOD_PROXY = 1;
export const LOD_FULL = 2;
export type Lod = 0 | 1 | 2;

export const LABEL_NONE = 0;
export const LABEL_BAR = 1;
export const LABEL_TRUNCATED = 2;
export const LABEL_FULL = 3;
export type LabelMode = 0 | 1 | 2 | 3;

// ---------------------------------------------------------------------------
// 1 + 2. Tier selection and cross-fade
// ---------------------------------------------------------------------------

/**
 * Result of blending tiers. Indices refer to the `tiers` array; -1 means "the
 * shape's base content" (its own text, drawn when no tier applies).
 *
 * Draw `prev` at alpha (1 - t) and `cur` at alpha t. The two alphas always sum
 * to exactly 1, so there is never a frame with nothing drawn, and at most two
 * layers are ever on screen.
 */
export interface TierBlend {
  cur: number;
  prev: number;
  t: number;
}

export function newTierBlend(): TierBlend {
  return { cur: -1, prev: -1, t: 1 };
}

/**
 * Index of the active tier: the one with the LARGEST minPx that is <= px, or -1.
 * Works on unsorted arrays (it never assumes order); ties go to the later entry;
 * NaN minPx entries are ignored; NaN/negative px counts as 0.
 */
export function selectTier(tiers: readonly DetailTier[] | undefined, px: number): number {
  if (!tiers) return -1;
  const p = px > 0 ? px : 0;
  let best = -1;
  let bestM = -Infinity;
  for (let i = 0; i < tiers.length; i++) {
    const m = (tiers[i] as DetailTier).minPx;
    if (m <= p && m >= bestM) {
      bestM = m;
      best = i;
    }
  }
  return best;
}

/**
 * Cross-fade state for `px`. `cur` is the active tier (as selectTier), `prev`
 * the tier just below it (largest minPx strictly smaller, or -1 for base
 * content), and `t` in [0,1] the smoothstep progress of `cur` fading in over
 * [minPx, minPx * (1 + FADE_BAND)].
 *
 * The band is clamped to the distance to the next tier above, so a tier has
 * finished fading in by the time the next one starts: the pair (prev, cur) is
 * therefore always continuous across a threshold, even when tiers are closer
 * together than FADE_BAND (the fade just gets quicker). A tier with
 * minPx <= 0 is always fully shown (t = 1).
 *
 * Pass `out` to avoid allocating. No tier applies -> cur = -1, prev = -1, t = 1.
 */
export function blendTiers(
  tiers: readonly DetailTier[] | undefined,
  px: number,
  out: TierBlend = newTierBlend(),
): TierBlend {
  out.cur = -1;
  out.prev = -1;
  out.t = 1;
  if (!tiers || tiers.length === 0) return out;
  const p = px > 0 ? px : 0; // NaN, negative -> 0
  const n = tiers.length;

  let cur = -1;
  let curM = -Infinity;
  let nextM = Infinity;
  for (let i = 0; i < n; i++) {
    const m = (tiers[i] as DetailTier).minPx;
    if (m !== m) continue; // NaN
    if (m <= p) {
      if (m >= curM) {
        curM = m;
        cur = i;
      }
    } else if (m < nextM) {
      nextM = m;
    }
  }
  if (cur < 0) return out;

  let prev = -1;
  let prevM = -Infinity;
  for (let i = 0; i < n; i++) {
    const m = (tiers[i] as DetailTier).minPx;
    if (m < curM && m >= prevM) {
      prevM = m;
      prev = i;
    }
  }
  out.cur = cur;
  out.prev = prev;

  if (!(curM > 0)) return out; // always-on tier: t = 1
  let w = curM * FADE_BAND;
  const gap = nextM - curM;
  if (gap < w) w = gap;
  const x = (p - curM) / w;
  if (!(x < 1)) out.t = 1; // also catches NaN (inf - inf)
  else if (x <= 0) out.t = 0;
  else out.t = x * x * (3 - 2 * x);
  return out;
}

// ---------------------------------------------------------------------------
// Text resolution (tiers + default tiers)
// ---------------------------------------------------------------------------

/** The two text layers to draw. Either alpha may be 0; either text may be "". */
export interface TextBlend {
  from: string;
  fromAlpha: number;
  to: string;
  toAlpha: number;
}

export function newTextBlend(): TextBlend {
  return { from: '', fromAlpha: 0, to: '', toAlpha: 0 };
}

/** The shape's own text: what it shows when no explicit tier applies. */
export function baseTextOf(shape: Shape): string {
  switch (shape.type) {
    case 'geo':
    case 'arrow':
      return shape.label.text;
    case 'note':
    case 'text':
      return shape.props.text;
    case 'frame':
      return shape.name;
    default:
      return '';
  }
}

function usable(detail: DetailTier[] | undefined): detail is DetailTier[] {
  return detail !== undefined && detail.length > 0;
}

interface ImplicitEntry {
  tiers: DetailTier[] | null;
  src: string;
  h: number;
  fontSize: number;
}
const implicitCache = new WeakMap<object, ImplicitEntry>();

function fontSizeOf(shape: Shape): number {
  return shape.type === 'geo' ? shape.label.fontSize : shape.type === 'note' ? shape.props.fontSize : 0;
}

function firstLine(text: string): string {
  const nl = text.indexOf('\n');
  return nl < 0 ? text : text.slice(0, nl);
}

/** Height (px) at which text of `fontSize` world units reaches `fontPx`. */
function pxForFont(fontPx: number, h: number, fontSize: number, fallback: number): number {
  return fontSize > 0 && h > 0 && Number.isFinite(fontSize) && Number.isFinite(h) ? (fontPx * h) / fontSize : fallback;
}

/**
 * Implicit tiers for a shape with no hand-authored `detail`, or null when the
 * shape has nothing to reveal. The tiers REPLACE the base text (callers treat
 * base as "" when these are used), and are derived from the label policy so the
 * two agree: a tier appears exactly when its text would be legible.
 *
 *  - frame: its name at every size (landmarks must survive zooming far out).
 *  - geo:   label from the height at which it reaches LABEL_LEGIBLE_FONT_PX.
 *  - note:  first line from legible size, full text from LABEL_FULL_FONT_PX
 *           (only when the text has more than one line).
 *  - everything else: null.
 *
 * Memoised per shape object (WeakMap) and revalidated against text/height/font,
 * so unchanged shapes cost one lookup per frame and no allocation.
 */
export function implicitTiers(shape: Shape): DetailTier[] | null {
  const t = shape.type;
  if (t !== 'geo' && t !== 'note' && t !== 'frame') return null;
  const src = baseTextOf(shape);
  const fontSize = fontSizeOf(shape);
  const hit = implicitCache.get(shape);
  if (hit && hit.src === src && hit.h === shape.h && hit.fontSize === fontSize) return hit.tiers;

  let tiers: DetailTier[] | null = null;
  if (src.length > 0) {
    if (t === 'frame') {
      tiers = [{ minPx: 0, text: src }];
    } else {
      const legible = pxForFont(LABEL_LEGIBLE_FONT_PX, shape.h, fontSize, 20);
      const first = firstLine(src);
      if (t === 'note' && first.length !== src.length) {
        const full = pxForFont(LABEL_FULL_FONT_PX, shape.h, fontSize, 60);
        tiers = [
          { minPx: legible, text: first },
          { minPx: Math.max(full, legible * (1 + FADE_BAND)), text: src },
        ];
      } else {
        tiers = [{ minPx: legible, text: src }];
      }
    }
  }
  implicitCache.set(shape, { tiers, src, h: shape.h, fontSize });
  return tiers;
}

/** Explicit `shape.detail` if present, else the implicit tiers, else null. */
export function effectiveTiers(shape: Shape): DetailTier[] | null {
  return usable(shape.detail) ? shape.detail : implicitTiers(shape);
}

/**
 * What text to draw for `shape` at `px`, as two layers cross-faded. With
 * explicit tiers the base layer is the shape's own text (below the first tier
 * you see what you see today); with implicit tiers the base layer is empty.
 * `from`/`to` are existing string references, never built.
 */
export function textBlend(shape: Shape, px: number, out: TextBlend = newTextBlend()): TextBlend {
  const explicit = usable(shape.detail);
  const tiers = explicit ? shape.detail : implicitTiers(shape);
  if (!tiers) {
    out.from = '';
    out.fromAlpha = 0;
    out.to = baseTextOf(shape);
    out.toAlpha = 1;
    return out;
  }
  const base = explicit ? baseTextOf(shape) : '';
  const b = blendTiers(tiers, px, scratch);
  if (b.cur < 0) {
    out.from = '';
    out.fromAlpha = 0;
    out.to = base;
    out.toAlpha = 1;
    return out;
  }
  out.to = (tiers[b.cur] as DetailTier).text;
  out.toAlpha = b.t;
  out.from = b.prev < 0 ? base : (tiers[b.prev] as DetailTier).text;
  out.fromAlpha = 1 - b.t;
  return out;
}
const scratch: TierBlend = newTierBlend();

// ---------------------------------------------------------------------------
// 3. Label legibility policy
// ---------------------------------------------------------------------------

/**
 * Whether and how to draw a label.
 *
 * @param fontPx   Rendered font size in CSS px: fontSize * cameraScale
 *                 (or fontSize * view.scale / view.dpr in the renderer).
 * @param widthPx  Horizontal room for the text in CSS px. Default Infinity.
 * @param chars    Length of the text (longest line is fine). Default 0.
 *
 * - fontPx < 2           LABEL_NONE       a bar would be a sub-pixel smear.
 * - 2 <= fontPx < 7      LABEL_BAR        grey placeholder; glyphs are noise.
 * - 7 <= fontPx < 11     LABEL_TRUNCATED  if the text does not fit one line,
 *                        otherwise LABEL_FULL (nothing to truncate).
 * - fontPx >= 11         LABEL_FULL
 * Non-finite or negative fontPx (NaN) -> LABEL_NONE; Infinity -> LABEL_FULL.
 */
export function labelMode(fontPx: number, widthPx = Infinity, chars = 0): LabelMode {
  if (!(fontPx >= LABEL_NONE_FONT_PX)) return LABEL_NONE;
  if (fontPx < LABEL_LEGIBLE_FONT_PX) return LABEL_BAR;
  if (fontPx >= LABEL_FULL_FONT_PX) return LABEL_FULL;
  return chars * fontPx * AVG_CHAR_EM > widthPx ? LABEL_TRUNCATED : LABEL_FULL;
}

/** How many characters fit on one line of `widthPx` at `fontPx` (>= 0). */
export function fitChars(fontPx: number, widthPx: number): number {
  if (!(fontPx > 0) || !(widthPx > 0)) return 0;
  const n = Math.floor(widthPx / (fontPx * AVG_CHAR_EM));
  return n > 0 ? n : 0;
}

/**
 * Geometry for a LABEL_BAR placeholder, as fractions: the bar is
 * `barLength(...)` px wide and `fontPx * BAR_HEIGHT_EM` tall, centred on the
 * text's line. Width approximates the text's real extent, capped to the room.
 */
export const BAR_HEIGHT_EM = 0.5;
export function barLength(fontPx: number, widthPx: number, chars: number): number {
  const est = chars * fontPx * AVG_CHAR_EM;
  const cap = widthPx > 0 ? widthPx : 0;
  return est < cap ? (est > 0 ? est : 0) : cap;
}

// ---------------------------------------------------------------------------
// 4. Proxy / LOD
// ---------------------------------------------------------------------------

/**
 * LOD_SKIP, LOD_PROXY or LOD_FULL for a shape whose largest on-screen dimension
 * is `px` CSS px. Stroke-only types proxy later than area types (see consts).
 * NaN/negative -> LOD_SKIP; Infinity/huge -> LOD_FULL.
 */
export function lodFor(px: number, type: Shape['type']): Lod {
  if (!(px >= LOD_SKIP_PX)) return LOD_SKIP;
  const proxyBelow = type === 'draw' || type === 'line' || type === 'arrow' ? LOD_PROXY_STROKE_PX : LOD_PROXY_AREA_PX;
  return px < proxyBelow ? LOD_PROXY : LOD_FULL;
}

/**
 * Opacity multiplier in [0,1] for the skip->proxy edge, so shapes fade in from
 * 0.4px to 0.8px instead of popping. 1 everywhere at or above 0.8px.
 */
export function lodFade(px: number): number {
  if (!(px > LOD_SKIP_PX)) return 0;
  const x = (px - LOD_SKIP_PX) / LOD_SKIP_FADE_PX;
  return x >= 1 ? 1 : x * x * (3 - 2 * x);
}

export interface ProxyStyle {
  /** Unresolved colour; pass through the theme resolver. */
  color: Color;
  /** Opacity multiplier in [0,1] (ink coverage of the real shape, roughly). */
  alpha: number;
}

const GREY: Color = '#8a8a8a';

export function newProxyStyle(): ProxyStyle {
  return { color: GREY, alpha: 1 };
}

/**
 * Flat colour and coverage for a proxy rect, chosen to match what the real
 * shape would average to on screen:
 *  - solid fill            -> fill colour, full opacity
 *  - semi fill             -> fill colour, 0.5 (it is drawn translucent)
 *  - hachure               -> stroke colour, 0.5 (half ink, half paper)
 *  - no fill (outline)     -> stroke colour, 0.55 (a thin ring, mostly paper)
 *  - note / frame          -> fill colour, full opacity
 *  - text                  -> text colour, 0.5 (glyphs cover about half a line)
 *  - draw/line/arrow       -> stroke colour, full (highlighter: 0.5)
 *  - image/group/other     -> neutral grey, 0.7
 * Shape opacity is NOT folded in; the caller already applies it.
 * Allocation-free when `out` is passed.
 */
export function proxyStyle(shape: Shape, out: ProxyStyle = newProxyStyle()): ProxyStyle {
  switch (shape.type) {
    case 'geo': {
      const s = shape.style;
      switch (s.fillStyle) {
        case 'solid':
          out.color = s.fill;
          out.alpha = 1;
          break;
        case 'semi':
          out.color = s.fill;
          out.alpha = 0.5;
          break;
        case 'hachure':
          out.color = s.stroke;
          out.alpha = 0.5;
          break;
        default:
          out.color = s.stroke;
          out.alpha = 0.55;
      }
      return out;
    }
    case 'draw':
      out.color = shape.style.stroke;
      out.alpha = shape.highlighter ? 0.5 : 1;
      return out;
    case 'line':
    case 'arrow':
      out.color = shape.style.stroke;
      out.alpha = 1;
      return out;
    case 'note':
    case 'frame':
      out.color = shape.fill;
      out.alpha = 1;
      return out;
    case 'text':
      out.color = shape.props.color;
      out.alpha = 0.5;
      return out;
    default:
      out.color = GREY;
      out.alpha = 0.7;
      return out;
  }
}

// ---------------------------------------------------------------------------
// 5. Zoom-to-reveal
// ---------------------------------------------------------------------------

export interface Reveal {
  /** Index into the tiers array of the tier that will appear. */
  tier: number;
  /** Camera scale (scaleOf, CSS px per world unit) at which it is fully shown. */
  scale: number;
  /** On-screen height (CSS px) at that scale. */
  px: number;
  /** True if the whole shape still fits the viewport at `scale`. */
  fits: boolean;
  /** False if `scale` exceeds the camera's MAX_SCALE (cannot be reached). */
  reachable: boolean;
}

/** Camera scale at which a shape of world height `h` is `px` CSS px tall. */
export function scaleForPx(h: number, px: number): number {
  return h > 0 ? px / h : Infinity;
}

/**
 * The next tier to appear as the user zooms in: the one with the smallest
 * threshold not yet fully faded in at `curScale`, and the camera scale at which
 * it IS fully faded in (minPx * (1 + FADE_BAND) when `full`, else minPx exactly,
 * where it has only just begun). Tiers with minPx <= 0 are always on and never
 * returned. Null when the shape has nothing further to reveal, has no usable
 * height, or the arguments are not finite.
 *
 * Inverse property: blendTiers(tiers, h * result.scale) is {cur: tier, t: 1}
 * (full) or {cur: tier, t ~= 0} (not full; the tier has just begun).
 *
 * @param vw,vh  viewport size in CSS px, used only for `fits`.
 */
export function nextReveal(
  tiers: readonly DetailTier[] | undefined,
  w: number,
  h: number,
  curScale: number,
  vw: number,
  vh: number,
  full = true,
): Reveal | null {
  if (!tiers || tiers.length === 0) return null;
  if (!(h > 0) || !Number.isFinite(h) || !(curScale > 0)) return null;
  const k = full ? 1 + FADE_BAND : 1;
  const cur = h * curScale;
  let best = -1;
  let bestM = Infinity;
  for (let i = 0; i < tiers.length; i++) {
    const m = (tiers[i] as DetailTier).minPx;
    if (!(m > 0) || !Number.isFinite(m)) continue;
    if (m * k > cur && m < bestM) {
      bestM = m;
      best = i;
    }
  }
  if (best < 0) return null;
  // Nudge past the edge so float round-trips (h * (px / h)) still land inside.
  const px = bestM * k * (1 + 1e-9);
  const scale = scaleForPx(h, px);
  return {
    tier: best,
    scale,
    px,
    fits: w * scale <= vw && h * scale <= vh,
    reachable: scale <= MAX_SCALE,
  };
}

/** `nextReveal` over `effectiveTiers(shape)`, so unannotated shapes work too. */
export function nextRevealFor(shape: Shape, curScale: number, vw: number, vh: number, full = true): Reveal | null {
  return nextReveal(effectiveTiers(shape) ?? undefined, shape.w, shape.h, curScale, vw, vh, full);
}
