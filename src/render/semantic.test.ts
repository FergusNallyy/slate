import { describe, it, expect } from 'vitest';
import type { DetailTier, FrameShape, GeoShape, NoteShape, Shape, TextShape } from '@/core/types';
import {
  FADE_BAND,
  LABEL_BAR,
  LABEL_FULL,
  LABEL_NONE,
  LABEL_TRUNCATED,
  LOD_FULL,
  LOD_PROXY,
  LOD_SKIP,
  barLength,
  blendTiers,
  effectiveTiers,
  fitChars,
  implicitTiers,
  labelMode,
  lodFade,
  lodFor,
  newTextBlend,
  nextReveal,
  nextRevealFor,
  proxyStyle,
  selectTier,
  textBlend,
} from './semantic';

const T: DetailTier[] = [
  { minPx: 20, text: 'a' },
  { minPx: 100, text: 'b' },
  { minPx: 400, text: 'c' },
];

const style = {
  stroke: 't:black',
  fill: 't:accent1',
  fillStyle: 'solid',
  strokeWidth: 'm',
  dash: 'solid',
  sketchiness: 0,
} as const;
const text = (t: string, fontSize = 20) =>
  ({ text: t, font: 'sans', fontSize, bold: false, italic: false, align: 'left', valign: 'top', color: 't:black' }) as const;
const base = { parent: null, index: 'a', x: 0, y: 0, w: 200, h: 100, rotation: 0, opacity: 1, locked: false, hidden: false };

const geo = (label: string, over: Partial<GeoShape> = {}): GeoShape =>
  ({ ...base, id: 'g', type: 'geo', geo: 'rect', style, label: text(label), ...over }) as GeoShape;
const note = (t: string, over: Partial<NoteShape> = {}): NoteShape =>
  ({ ...base, id: 'n', type: 'note', props: text(t), fill: 't:yellow', ...over }) as NoteShape;
const frame = (name: string): FrameShape =>
  ({
    ...base,
    id: 'f',
    type: 'frame',
    name,
    background: null,
    fill: 't:white',
    tidy: 'none',
    liveTidy: false,
    innerCamera: null,
  }) as FrameShape;

describe('selectTier', () => {
  it('is -1 below the first threshold, and picks the largest satisfied', () => {
    expect(selectTier(T, 19.99)).toBe(-1);
    expect(selectTier(T, 20)).toBe(0);
    expect(selectTier(T, 99.99)).toBe(0);
    expect(selectTier(T, 100)).toBe(1);
    expect(selectTier(T, 399)).toBe(1);
    expect(selectTier(T, 400)).toBe(2);
    expect(selectTier(T, 1e6)).toBe(2);
  });
  it('handles degenerate inputs', () => {
    expect(selectTier(undefined, 50)).toBe(-1);
    expect(selectTier([], 50)).toBe(-1);
    expect(selectTier(T, 0)).toBe(-1);
    expect(selectTier(T, NaN)).toBe(-1);
    expect(selectTier(T, -5)).toBe(-1);
    expect(selectTier(T, Infinity)).toBe(2);
    expect(selectTier([{ minPx: NaN, text: 'x' }], 5)).toBe(-1);
  });
  it('does not rely on sort order', () => {
    const u = [T[2]!, T[0]!, T[1]!];
    expect(selectTier(u, 150)).toBe(2); // minPx 100 sits at index 2
    expect(selectTier(u, 500)).toBe(0);
  });
});

describe('blendTiers', () => {
  it('is 0 at the threshold, 1 at the band end, and exact outside', () => {
    expect(blendTiers(T, 20)).toEqual({ cur: 0, prev: -1, t: 0 });
    expect(blendTiers(T, 20 * (1 + FADE_BAND))).toMatchObject({ cur: 0, t: 1 });
    expect(blendTiers(T, 19.99)).toEqual({ cur: -1, prev: -1, t: 1 });
    expect(blendTiers(T, 60)).toMatchObject({ cur: 0, t: 1 });
  });
  it('ramps monotonically inside the band', () => {
    let last = -1;
    for (let i = 0; i <= 100; i++) {
      const px = 100 + (100 * FADE_BAND * i) / 100;
      const b = blendTiers(T, px);
      expect(b.cur).toBe(1);
      expect(b.prev).toBe(0);
      expect(b.t).toBeGreaterThanOrEqual(last);
      last = b.t;
    }
    expect(last).toBeCloseTo(1, 9);
  });
  it('has continuous alphas summing to 1 across every transition (no gap, no double-draw)', () => {
    let prevT = 0;
    let prevCur = -2;
    let prevPrev = -2;
    for (let px = 1; px < 800; px += 0.05) {
      const b = blendTiers(T, px);
      const from = 1 - b.t;
      expect(from + b.t).toBe(1);
      expect(b.t).toBeGreaterThanOrEqual(0);
      expect(b.t).toBeLessThanOrEqual(1);
      if (b.cur === prevCur) {
        // Same pair: t only moves forward and by a small step.
        expect(b.t).toBeGreaterThanOrEqual(prevT - 1e-12);
        expect(b.t - prevT).toBeLessThan(0.1);
      } else if (prevCur !== -2) {
        // Tier changed: incoming starts invisible and the outgoing one was fully on.
        expect(b.t).toBeLessThan(0.05);
        expect(prevT).toBeGreaterThan(0.95);
        expect(b.prev).toBe(prevCur);
      }
      void prevPrev;
      prevCur = b.cur;
      prevPrev = b.prev;
      prevT = b.t;
    }
  });
  it('keeps adjacent tiers continuous even when closer than the fade band', () => {
    const close: DetailTier[] = [
      { minPx: 100, text: 'x' },
      { minPx: 105, text: 'y' },
    ];
    const at = blendTiers(close, 104.999999);
    expect(at.cur).toBe(0);
    expect(at.t).toBeGreaterThan(0.999);
    expect(blendTiers(close, 105)).toEqual({ cur: 1, prev: 0, t: 0 });
  });
  it('reuses the out object', () => {
    const out = { cur: 9, prev: 9, t: 9 };
    expect(blendTiers(T, 50, out)).toBe(out);
    expect(out.cur).toBe(0);
  });
  it('survives degenerate inputs', () => {
    expect(blendTiers(undefined, 10)).toEqual({ cur: -1, prev: -1, t: 1 });
    expect(blendTiers([], 10)).toEqual({ cur: -1, prev: -1, t: 1 });
    expect(blendTiers(T, 0)).toEqual({ cur: -1, prev: -1, t: 1 });
    expect(blendTiers(T, NaN)).toEqual({ cur: -1, prev: -1, t: 1 });
    expect(blendTiers(T, 1e6)).toEqual({ cur: 2, prev: 1, t: 1 });
    expect(blendTiers(T, Infinity)).toMatchObject({ cur: 2, t: 1 });
    expect(blendTiers([{ minPx: 0, text: 'z' }], 0)).toEqual({ cur: 0, prev: -1, t: 1 });
    expect(blendTiers([{ minPx: -5, text: 'z' }], 1)).toMatchObject({ cur: 0, t: 1 });
    expect(blendTiers([{ minPx: NaN, text: 'z' }], 50)).toEqual({ cur: -1, prev: -1, t: 1 });
  });
  it('handles an unsorted array and duplicates', () => {
    const u = [T[2]!, T[0]!, T[1]!];
    expect(blendTiers(u, 150)).toMatchObject({ cur: 2, prev: 1, t: 1 });
    const dup = [
      { minPx: 50, text: 'p' },
      { minPx: 50, text: 'q' },
    ];
    const b = blendTiers(dup, 80);
    expect(b.cur).toBe(1);
    expect(b.prev).toBe(-1);
  });
});

describe('textBlend', () => {
  it('uses the shape text as base with explicit tiers, cross-fading to them', () => {
    const g = geo('base', { detail: T });
    const out = newTextBlend();
    expect(textBlend(g, 5, out)).toMatchObject({ to: 'base', toAlpha: 1, fromAlpha: 0 });
    const mid = textBlend(g, 20 + 20 * FADE_BAND * 0.5, newTextBlend());
    expect(mid.from).toBe('base');
    expect(mid.to).toBe('a');
    expect(mid.fromAlpha + mid.toAlpha).toBeCloseTo(1, 12);
    expect(mid.toAlpha).toBeGreaterThan(0);
    expect(mid.toAlpha).toBeLessThan(1);
    expect(textBlend(g, 500, out)).toMatchObject({ to: 'c', toAlpha: 1, fromAlpha: 0 });
  });
  it('returns plain base text for shapes with nothing to reveal', () => {
    const t = { ...base, id: 't', type: 'text', props: text('hello'), autoWidth: true } as TextShape;
    expect(textBlend(t, 3)).toMatchObject({ to: 'hello', toAlpha: 1 });
    expect(textBlend({ ...base, id: 'g2', type: 'group' } as Shape, 3).to).toBe('');
  });
});

describe('implicit tiers', () => {
  it('frame shows its name at every size', () => {
    const f = frame('Roadmap');
    expect(implicitTiers(f)).toEqual([{ minPx: 0, text: 'Roadmap' }]);
    for (const px of [0, 1, 30, 1e6]) expect(textBlend(f, px).to).toBe('Roadmap');
    expect(implicitTiers(frame(''))).toBeNull();
  });
  it('geo label appears once its font would be legible, and not before', () => {
    // h=100, fontSize=20 -> font is 7px at 7*100/20 = 35px tall.
    const g = geo('Hello');
    const tiers = implicitTiers(g)!;
    expect(tiers).toHaveLength(1);
    expect(tiers[0]!.minPx).toBeCloseTo(35, 9);
    expect(textBlend(g, 30).to).toBe('');
    expect(textBlend(g, 30).toAlpha).toBe(1);
    expect(textBlend(g, 35 * (1 + FADE_BAND) + 1).to).toBe('Hello');
    expect(implicitTiers(geo(''))).toBeNull();
  });
  it('note shows its first line, then the full text', () => {
    const n = note('Title\nbody line\nmore');
    const tiers = implicitTiers(n)!;
    expect(tiers).toHaveLength(2);
    expect(tiers[0]).toMatchObject({ text: 'Title' });
    expect(tiers[1]).toMatchObject({ text: 'Title\nbody line\nmore' });
    expect(tiers[1]!.minPx).toBeGreaterThan(tiers[0]!.minPx);
    expect(textBlend(n, 5).to).toBe('');
    expect(textBlend(n, tiers[0]!.minPx * 1.5).to).toBe('Title');
    expect(textBlend(n, 1e4).to).toBe('Title\nbody line\nmore');
    expect(implicitTiers(note('one line'))).toHaveLength(1);
  });
  it('is memoised but revalidates when the shape changes', () => {
    const n = note('a\nb');
    expect(implicitTiers(n)).toBe(implicitTiers(n));
    const before = implicitTiers(n);
    n.props = { ...n.props, text: 'c' };
    expect(implicitTiers(n)).not.toBe(before);
    expect(implicitTiers(n)![0]!.text).toBe('c');
  });
  it('explicit detail wins; other types have none; bad geometry falls back', () => {
    expect(effectiveTiers(geo('x', { detail: T }))).toBe(T);
    expect(effectiveTiers(geo('x', { detail: [] }))).toEqual(implicitTiers(geo('x')));
    expect(implicitTiers({ ...base, id: 'gr', type: 'group' } as Shape)).toBeNull();
    const zero = implicitTiers(geo('x', { h: 0 }))!;
    expect(zero[0]!.minPx).toBe(20);
    expect(Number.isFinite(implicitTiers(geo('x', { h: NaN }))![0]!.minPx)).toBe(true);
  });
});

describe('labelMode', () => {
  it('produces all four outcomes across sizes', () => {
    expect(labelMode(0)).toBe(LABEL_NONE);
    expect(labelMode(1.99)).toBe(LABEL_NONE);
    expect(labelMode(2)).toBe(LABEL_BAR);
    expect(labelMode(6.99)).toBe(LABEL_BAR);
    expect(labelMode(7, 40, 30)).toBe(LABEL_TRUNCATED);
    expect(labelMode(10.9, 40, 30)).toBe(LABEL_TRUNCATED);
    expect(labelMode(11, 40, 30)).toBe(LABEL_FULL);
    expect(labelMode(24)).toBe(LABEL_FULL);
  });
  it('does not truncate text that fits', () => {
    expect(labelMode(8, 200, 10)).toBe(LABEL_FULL); // 10*8*.55 = 44 < 200
    expect(labelMode(8)).toBe(LABEL_FULL);
  });
  it('is monotone: more size never yields a lower mode (fixed text)', () => {
    let last = 0;
    for (let f = 0; f < 40; f += 0.25) {
      const m = labelMode(f, 60, 20);
      // TRUNCATED -> FULL is the only non-numeric ordering concern: both >= BAR
      expect(m).toBeGreaterThanOrEqual(last);
      last = m;
    }
  });
  it('handles extremes', () => {
    expect(labelMode(NaN)).toBe(LABEL_NONE);
    expect(labelMode(-3)).toBe(LABEL_NONE);
    expect(labelMode(1e6)).toBe(LABEL_FULL);
    expect(labelMode(Infinity)).toBe(LABEL_FULL);
  });
  it('fitChars and barLength are bounded', () => {
    expect(fitChars(10, 55)).toBe(10);
    expect(fitChars(0, 55)).toBe(0);
    expect(fitChars(10, NaN)).toBe(0);
    expect(barLength(4, 100, 10)).toBeCloseTo(22, 9);
    expect(barLength(4, 10, 100)).toBe(10);
    expect(barLength(4, -1, 5)).toBe(0);
    expect(barLength(NaN, 10, 5)).toBe(10); // NaN estimate never exceeds the cap
  });
});

describe('lod / proxy decisions', () => {
  it('skips, proxies and draws area shapes at the right sizes', () => {
    expect(lodFor(0, 'geo')).toBe(LOD_SKIP);
    expect(lodFor(0.39, 'geo')).toBe(LOD_SKIP);
    expect(lodFor(0.4, 'geo')).toBe(LOD_PROXY);
    expect(lodFor(2.99, 'note')).toBe(LOD_PROXY);
    expect(lodFor(3, 'note')).toBe(LOD_FULL);
    expect(lodFor(1e6, 'frame')).toBe(LOD_FULL);
  });
  it('stroke shapes proxy only below 1.5px', () => {
    expect(lodFor(1.49, 'line')).toBe(LOD_PROXY);
    expect(lodFor(1.5, 'arrow')).toBe(LOD_FULL);
    expect(lodFor(2, 'draw')).toBe(LOD_FULL);
  });
  it('degenerate sizes', () => {
    expect(lodFor(NaN, 'geo')).toBe(LOD_SKIP);
    expect(lodFor(-1, 'geo')).toBe(LOD_SKIP);
    expect(lodFor(Infinity, 'geo')).toBe(LOD_FULL);
  });
  it('lodFade ramps 0 -> 1 monotonically', () => {
    expect(lodFade(0)).toBe(0);
    expect(lodFade(0.4)).toBe(0);
    expect(lodFade(NaN)).toBe(0);
    expect(lodFade(0.8)).toBe(1);
    expect(lodFade(1e6)).toBe(1);
    let last = 0;
    for (let px = 0.4; px <= 0.8; px += 0.01) {
      const a = lodFade(px);
      expect(a).toBeGreaterThanOrEqual(last);
      last = a;
    }
  });
  it('picks proxy colour from fill/stroke by fill style', () => {
    expect(proxyStyle(geo('', { style: { ...style, fillStyle: 'solid' } }))).toEqual({ color: 't:accent1', alpha: 1 });
    expect(proxyStyle(geo('', { style: { ...style, fillStyle: 'semi' } }))).toEqual({ color: 't:accent1', alpha: 0.5 });
    expect(proxyStyle(geo('', { style: { ...style, fillStyle: 'none' } }))).toEqual({ color: 't:black', alpha: 0.55 });
    expect(proxyStyle(geo('', { style: { ...style, fillStyle: 'hachure' } }))).toEqual({ color: 't:black', alpha: 0.5 });
    expect(proxyStyle(note('x'))).toEqual({ color: 't:yellow', alpha: 1 });
    expect(proxyStyle(frame('f'))).toEqual({ color: 't:white', alpha: 1 });
    const img = { ...base, id: 'i', type: 'image' } as Shape;
    const out = { color: 't:x' as const, alpha: 0 };
    expect(proxyStyle(img, out)).toBe(out);
    expect(out.alpha).toBeGreaterThan(0);
  });
});

describe('nextReveal', () => {
  const vw = 1000;
  const vh = 800;
  it('finds the next not-yet-visible tier and inverts through blendTiers (full)', () => {
    const h = 50;
    // current 5px tall -> tier 0 (20px) is next
    const r = nextReveal(T, 100, h, 0.1, vw, vh)!;
    expect(r.tier).toBe(0);
    const b = blendTiers(T, h * r.scale);
    expect(b.cur).toBe(0);
    expect(b.t).toBe(1);
    expect(r.px).toBeCloseTo(20 * (1 + FADE_BAND), 6);
  });
  it('inverts for every tier and every h, full and not full', () => {
    for (const h of [0.001, 1, 37.3, 1e5, 1e9]) {
      for (const full of [true, false]) {
        let scale = 1e-9 / h;
        for (let guard = 0; guard < 5; guard++) {
          const r = nextReveal(T, h, h, scale, vw, vh, full);
          if (!r) break;
          const b = blendTiers(T, h * r.scale);
          expect(b.cur).toBe(r.tier);
          if (full) expect(b.t).toBe(1);
          else expect(b.t).toBeLessThan(1e-6);
          scale = r.scale;
        }
      }
    }
  });
  it('walks tiers in order and ends with null', () => {
    const seen: number[] = [];
    let s = 0.001;
    for (let i = 0; i < 10; i++) {
      const r = nextReveal(T, 10, 10, s, vw, vh);
      if (!r) break;
      seen.push(r.tier);
      s = r.scale;
    }
    expect(seen).toEqual([0, 1, 2]);
  });
  it('reports fits and reachable', () => {
    const r = nextReveal(T, 100, 100, 0.0001, 1000, 800)!; // 20*1.25 = 25px tall
    expect(r.fits).toBe(true);
    const big = nextReveal([{ minPx: 5000, text: 'x' }], 100, 100, 1, 1000, 800)!;
    expect(big.fits).toBe(false);
    const far = nextReveal([{ minPx: 20, text: 'x' }], 1, 1e-9, 1, 1000, 800)!;
    expect(far.reachable).toBe(false);
  });
  it('returns null for degenerate input', () => {
    expect(nextReveal(undefined, 1, 1, 1, vw, vh)).toBeNull();
    expect(nextReveal([], 1, 1, 1, vw, vh)).toBeNull();
    expect(nextReveal(T, 1, 0, 1, vw, vh)).toBeNull();
    expect(nextReveal(T, 1, NaN, 1, vw, vh)).toBeNull();
    expect(nextReveal(T, 1, 1, 0, vw, vh)).toBeNull();
    expect(nextReveal(T, 1, 1, NaN, vw, vh)).toBeNull();
    expect(nextReveal([{ minPx: 0, text: 'x' }], 1, 1, 1, vw, vh)).toBeNull();
    expect(nextReveal([{ minPx: NaN, text: 'x' }], 1, 1, 1, vw, vh)).toBeNull();
  });
  it('works on unannotated shapes via implicit tiers', () => {
    const g = geo('Hello'); // implicit tier at 35px, h=100
    const r = nextRevealFor(g, 0.01, vw, vh)!;
    expect(r.tier).toBe(0);
    expect(textBlend(g, g.h * r.scale).to).toBe('Hello');
    expect(nextRevealFor(g, 10, vw, vh)).toBeNull();
    expect(nextRevealFor(geo(''), 0.01, vw, vh)).toBeNull();
  });
});
