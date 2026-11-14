/**
 * Sketchy-fill helpers: deterministic RNG, polygon jitter and hachure hatching.
 *
 * Everything here is a pure function of its inputs. Callers cache the results
 * (keyed by shape id + signature); nothing here may use Math.random, otherwise
 * a shape would re-randomise and flicker between frames.
 */

import type { Vec } from '@/core/types';
import type { CachedPath, PathSink } from '@/render/backends/types';

/** FNV-1a 32-bit string hash. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: tiny seeded PRNG returning [0,1). */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Peak jitter in world units for each sketchiness level, before size capping. */
const JITTER_AMP = [0, 1.4, 3.2] as const;

export function jitterAmount(sketchiness: 0 | 1 | 2, minDim: number): number {
  const base = JITTER_AMP[sketchiness];
  return Math.min(base, Math.max(0.2, minDim * 0.04)) * (sketchiness === 0 ? 0 : 1);
}

/** Insert points so that no edge is longer than `maxLen`. */
export function densify(pts: readonly Vec[], closed: boolean, maxLen: number): Vec[] {
  const out: Vec[] = [];
  const n = pts.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = pts[i] as Vec;
    const b = pts[(i + 1) % n] as Vec;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(1, Math.min(64, Math.ceil(len / maxLen)));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  if (!closed && n > 0) out.push({ ...(pts[n - 1] as Vec) });
  return out;
}

/**
 * Deterministic jitter. Same (pts, seed, amp) always yields identical output.
 * Densifies first so long straight edges wobble rather than only their corners.
 */
export function jitterPoints(pts: readonly Vec[], closed: boolean, seed: number, amp: number): Vec[] {
  if (amp <= 0) return pts.map((p) => ({ x: p.x, y: p.y }));
  const rng = makeRng(seed);
  const dense = densify(pts, closed, Math.max(12, amp * 8));
  return dense.map((p) => ({
    x: p.x + (rng() * 2 - 1) * amp,
    y: p.y + (rng() * 2 - 1) * amp,
  }));
}

/**
 * Parallel hatch segments clipped to a polygon (even-odd). Returns a flat
 * [x1,y1,x2,y2,...] array. `angle` in radians; `gap` is the line spacing.
 */
export function hachureSegments(
  poly: readonly Vec[],
  angle: number,
  gap: number,
  seed: number,
  wobble: number,
): number[] {
  const out: number[] = [];
  const n = poly.length;
  if (n < 3 || gap <= 0) return out;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  // Rotate polygon by -angle so hatch lines become horizontal scanlines.
  const rx = new Float64Array(n);
  const ry = new Float64Array(n);
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = poly[i] as Vec;
    rx[i] = p.x * cos + p.y * sin;
    ry[i] = -p.x * sin + p.y * cos;
    if ((ry[i] as number) < minY) minY = ry[i] as number;
    if ((ry[i] as number) > maxY) maxY = ry[i] as number;
  }
  const rng = makeRng(seed);
  const xs: number[] = [];
  // Offset by half a gap so lines never graze a horizontal edge exactly.
  for (let y = minY + gap / 2; y < maxY; y += gap) {
    xs.length = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const y0 = ry[i] as number;
      const y1 = ry[j] as number;
      if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
        const t = (y - y0) / (y1 - y0);
        xs.push((rx[i] as number) + t * ((rx[j] as number) - (rx[i] as number)));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = (xs[k] as number) + (wobble > 0 ? (rng() * 2 - 1) * wobble : 0);
      const xb = (xs[k + 1] as number) + (wobble > 0 ? (rng() * 2 - 1) * wobble : 0);
      const ya = y + (wobble > 0 ? (rng() * 2 - 1) * wobble * 0.5 : 0);
      const yb = y + (wobble > 0 ? (rng() * 2 - 1) * wobble * 0.5 : 0);
      out.push(xa * cos - ya * sin, xa * sin + ya * cos, xb * cos - yb * sin, xb * sin + yb * cos);
    }
  }
  return out;
}

interface HachureEntry {
  sig: string;
  path: CachedPath;
  segments: number[];
}

const cache = new Map<string, HachureEntry>();
const CACHE_LIMIT = 4000;

/**
 * Cached hachure for a shape. Regenerated only when `sig` (size + style) changes.
 * Sketchiness 2 adds a perpendicular cross-hatch layer.
 */
export function hachureFor(
  id: string,
  sig: string,
  poly: () => readonly Vec[],
  gap: number,
  sketchiness: 0 | 1 | 2,
  minDim: number,
): CachedPath {
  return hachureEntry(id, sig, poly, gap, sketchiness, minDim).path;
}

export function hachureEntry(
  id: string,
  sig: string,
  poly: () => readonly Vec[],
  gap: number,
  sketchiness: 0 | 1 | 2,
  minDim: number,
): HachureEntry {
  const hit = cache.get(id);
  if (hit && hit.sig === sig) return hit;
  const seed = hashString(id);
  const pts = poly();
  const wobble = jitterAmount(sketchiness, minDim) * 0.6;
  const angle = -Math.PI / 4 + (sketchiness === 0 ? 0 : (makeRng(seed)() - 0.5) * 0.3);
  const segments = hachureSegments(pts, angle, gap, seed ^ 0x9e3779b9, wobble);
  if (sketchiness === 2) {
    segments.push(...hachureSegments(pts, angle + Math.PI / 2, gap * 1.6, seed ^ 0x85ebca6b, wobble));
  }
  if (!hit && cache.size >= CACHE_LIMIT) cache.clear();
  const path: CachedPath = hit
    ? hit.path
    : {
        id: `hachure:${id}`,
        version: 0,
        build: () => undefined,
      };
  const entry: HachureEntry = { sig, path, segments };
  path.build = (p: PathSink) => {
    p.beginPath();
    const s = entry.segments;
    for (let i = 0; i + 3 < s.length; i += 4) {
      p.moveTo(s[i] as number, s[i + 1] as number);
      p.lineTo(s[i + 2] as number, s[i + 3] as number);
    }
  };
  path.version++;
  cache.set(id, entry);
  return entry;
}

export function clearHachureCache(): void {
  cache.clear();
}
