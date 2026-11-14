/**
 * Laser pointer: a fading trail for pointing during a presentation.
 *
 * Purely ephemeral. Nothing is written to the store. Points are kept in world
 * coordinates, in a fixed-size ring buffer, with timestamps. drawOverlay draws
 * in device px, using the same camera-relative transform as the renderer, so
 * the trail stays at a constant pixel width at any zoom.
 *
 * Redraws: the trail asks for another overlay frame only while it has live
 * points. Once it empties, the overlay goes idle and costs nothing.
 */

import type { Pointer, ViewState } from '@/core/types';
import type { Editor } from '@/editor';
import type { Painter } from '@/render/backends/types';
import type { Tool } from '@/tools/ToolManager';

export const LASER_LIFETIME_MS = 1000;
export const LASER_CAPACITY = 256;
export const LASER_WIDTH_PX = 4;
export const LASER_COLOR = '#ff3b30';

/**
 * Opacity of a point `ageMs` old: 1 when fresh, falling linearly to 0 at the
 * lifetime. Strictly decreasing with age until it reaches 0.
 */
export function trailOpacity(ageMs: number, lifetimeMs: number = LASER_LIFETIME_MS): number {
  if (ageMs <= 0) return 1;
  if (ageMs >= lifetimeMs) return 0;
  return 1 - ageMs / lifetimeMs;
}

/**
 * Fixed-capacity ring buffer of timestamped world points. Index 0 is the
 * oldest point and size - 1 the newest. Timestamps must be non-decreasing.
 */
export class LaserTrail {
  private readonly xs: Float64Array;
  private readonly ys: Float64Array;
  private readonly ts: Float64Array;
  private readonly cap: number;
  private readonly life: number;
  private head = 0; // next write slot
  private count = 0;

  constructor(capacity: number = LASER_CAPACITY, lifetimeMs: number = LASER_LIFETIME_MS) {
    this.cap = capacity;
    this.life = lifetimeMs;
    this.xs = new Float64Array(capacity);
    this.ys = new Float64Array(capacity);
    this.ts = new Float64Array(capacity);
  }

  get size(): number {
    return this.count;
  }

  get lifetimeMs(): number {
    return this.life;
  }

  push(x: number, y: number, t: number): void {
    this.xs[this.head] = x;
    this.ys[this.head] = y;
    this.ts[this.head] = t;
    this.head = (this.head + 1) % this.cap;
    // When full, the write above has already overwritten the oldest slot.
    if (this.count < this.cap) this.count++;
  }

  /** Drop points at least `lifetime` old. They are the oldest, so this only trims the front. */
  prune(now: number): void {
    while (this.count > 0 && now - this.ts[this.slot(0)]! >= this.life) {
      this.count--;
    }
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  x(i: number): number {
    return this.xs[this.slot(i)]!;
  }

  y(i: number): number {
    return this.ys[this.slot(i)]!;
  }

  t(i: number): number {
    return this.ts[this.slot(i)]!;
  }

  private slot(i: number): number {
    return (((this.head - this.count + i) % this.cap) + this.cap) % this.cap;
  }
}

export function createLaserTool(): Tool {
  const trail = new LaserTrail();
  let frameRequest = 0;

  function record(editor: Editor, p: Pointer, samples: readonly Pointer[]): void {
    const now = performance.now();
    if (samples.length === 0) trail.push(p.world.x, p.world.y, now);
    for (const s of samples) trail.push(s.world.x, s.world.y, now);
    editor.renderer.invalidate('overlay');
  }

  function stop(editor: Editor): void {
    if (frameRequest) cancelAnimationFrame(frameRequest);
    frameRequest = 0;
    if (trail.size > 0) {
      trail.clear();
      editor.renderer.invalidate('overlay');
    }
  }

  function draw(editor: Editor, p: Painter, view: ViewState): void {
    const now = performance.now();
    trail.prune(now);
    const n = trail.size;
    if (n === 0) return;

    const { originX, originY, scale, dpr } = view;
    const width = LASER_WIDTH_PX * dpr;
    const life = trail.lifetimeMs;

    // Local units become device px, matching the renderer's camera transform.
    p.save();
    p.setTransform(0, 0, 0, 1);
    let px = (trail.x(0) - originX) * scale;
    let py = (trail.y(0) - originY) * scale;
    for (let i = 1; i < n; i++) {
      const sx = (trail.x(i) - originX) * scale;
      const sy = (trail.y(i) - originY) * scale;
      const alpha = trailOpacity(now - trail.t(i), life);
      if (alpha > 0) {
        p.setAlpha(alpha);
        p.beginPath();
        p.moveTo(px, py);
        p.lineTo(sx, sy);
        p.stroke(LASER_COLOR, { width, cap: 'round' });
      }
      px = sx;
      py = sy;
    }
    // Head dot at the newest point.
    p.setAlpha(trailOpacity(now - trail.t(n - 1), life));
    p.beginPath();
    p.ellipse(px, py, width * 1.5, width * 1.5);
    p.fill(LASER_COLOR);
    p.setAlpha(1);
    p.restore();

    // Still fading: draw again next frame. The renderer clears its overlay dirty
    // flag after the painter returns, so an invalidate from inside this call would
    // be lost. Defer it to the next animation frame instead.
    if (!frameRequest) {
      frameRequest = requestAnimationFrame(() => {
        frameRequest = 0;
        editor.renderer.invalidate('overlay');
      });
    }
  }

  return {
    id: 'laser',
    cursor: 'crosshair',
    oneShot: false,

    onEnter() {
      trail.clear();
    },

    onExit(editor) {
      stop(editor);
    },

    onPointerDown(editor, p) {
      record(editor, p, [p]);
    },

    onPointerMove(editor, p, raw) {
      record(editor, p, raw);
    },

    drawOverlay(editor, p, view) {
      draw(editor, p, view);
    },
  };
}
