/**
 * Freehand pen + highlighter.
 *
 * One implementation, two registered instances: `createDrawTool('draw')` and
 * `createDrawTool('highlighter')`.
 *
 * The in-progress stroke lives only in `points` (world coords) and is shown via
 * renderer.setPreview(); the store and history are untouched until pointer-up,
 * when the stroke is simplified and committed as ONE 'Draw' transaction.
 *
 * Width variation
 * ---------------
 * Pens report real pressure, which we store in InkPoint.p unchanged. Mice (and
 * touch, which usually reports a constant 0.5) report nothing useful, so we
 * SYNTHESISE pressure from pointer speed: slower = thicker, faster = thinner,
 * like a felt pen pressed harder as you slow down. Dead-flat mouse lines are the
 * most obvious tell of a cheap whiteboard. Speed is measured in screen px/ms over
 * each frame's batch of coalesced samples (Pointer has no timestamp), then
 * smoothed with an EMA so width never jitters. Highlighters never vary: p is 1.
 */

import type { DrawShape, InkPoint, Pointer, Rect, ShapeStyle, StrokeWidth, ToolId, Vec } from '@/core/types';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';
import { clamp, lerp, simplify } from '@/core/geometry';

// -- pure maths (exported for tests) ----------------------------------------

/**
 * Input stabilisation ("streamline"): each stored point moves only part of
 * the way from the previous stored point towards the pen. Hand tremor and
 * digitiser noise are high-frequency, so they are averaged away, while the
 * deliberate path survives with a lag of a sample or two.
 *
 * It is applied as points ARRIVE rather than at render time, so the line you
 * see while drawing is exactly the line that gets committed. (Smoothing on
 * commit made the stroke visibly jump when you lifted the pen.)
 *
 * `smoothing` 0..1 is the user-facing setting; 0 stores raw samples.
 */
export function streamlineFactor(smoothing: number): number {
  return clamp(smoothing, 0, 1) * 0.85;
}

export function streamlinePoint(prev: Vec, raw: Vec, smoothing: number): Vec {
  const k = streamlineFactor(smoothing);
  return { x: prev.x + (raw.x - prev.x) * (1 - k), y: prev.y + (raw.y - prev.y) * (1 - k) };
}

/** Screen px of travel over which simulated pressure fully catches up. */
export const SYNTH_EASE_PX = 36;

/** Move simulated pressure towards `target` in proportion to distance moved. */
export function synthPressureStep(prev: number, target: number, segPx: number): number {
  return prev + (target - prev) * clamp(segPx / SYNTH_EASE_PX, 0, 1);
}

/** Real pen pressure is noisy sample to sample; ease towards it. */
export const PEN_PRESSURE_EASE = 0.4;

/** Legacy pressure curve, kept for older callers: 0 pressure draws at 30%. */
export const MIN_PRESSURE_SCALE = 0.3;

export function pressureToWidth(p: number, baseWidth: number): number {
  return baseWidth * (MIN_PRESSURE_SCALE + (1 - MIN_PRESSURE_SCALE) * clamp(p, 0, 1));
}

/** Speed (screen px per ms) at/above which a mouse stroke is at its thinnest. */
export const MAX_SPEED_PX_PER_MS = 2.5;
export const MIN_SYNTH_PRESSURE = 0.35;

/** Slower = thicker. 0 px/ms -> 1, MAX_SPEED -> MIN_SYNTH_PRESSURE. */
export function speedToPressure(pxPerMs: number): number {
  const t = clamp(pxPerMs / MAX_SPEED_PX_PER_MS, 0, 1);
  return lerp(1, MIN_SYNTH_PRESSURE, t);
}

/** Does this pointer carry no real pressure information? */
export function needsSynthPressure(p: Pick<Pointer, 'type' | 'pressure'>): boolean {
  return p.type === 'mouse' || (p.type !== 'pen' && p.pressure === 0.5);
}

/** Exponential smoothing step. */
export function smoothPressure(prev: number, target: number, alpha = 0.3): number {
  return prev + (target - prev) * alpha;
}

/**
 * RDP tolerance in world units that stays constant in SCREEN terms.
 * `scale` is CSS px per world unit (zoom).
 */
export function simplifyTolerance(scale: number, screenPx = 0.75): number {
  return screenPx / Math.max(scale, 1e-12);
}

/** Axis-aligned bounds of a point list (any space). Empty list -> zero rect. */
export function boundsOfPoints(pts: readonly Vec[]): Rect {
  if (pts.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export interface StrokeGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Local to (x, y). */
  points: InkPoint[];
}

/** World-space samples -> shape box (world) + points local to its (x, y). */
export function strokeGeometry(world: readonly InkPoint[]): StrokeGeometry {
  const b = boundsOfPoints(world);
  return {
    x: b.x,
    y: b.y,
    w: b.w,
    h: b.h,
    points: world.map((p) => ({ x: p.x - b.x, y: p.y - b.y, p: p.p })),
  };
}

// -- tool --------------------------------------------------------------------

/**
 * Nominal widths in world units, used for the eraser hit radius. Kept here so
 * draw and eraser agree. ASSUMPTION: the draw shape util uses the same table.
 */
export const STROKE_WIDTH_WORLD: Record<StrokeWidth, number> = { s: 2, m: 4, l: 8, xl: 14 };
export const HIGHLIGHTER_OPACITY = 0.45;

export interface DrawStyleOptions {
  stroke: ShapeStyle['stroke'];
  strokeWidth: StrokeWidth;
  /** 0..1. Stabilisation against hand wobble; see streamlinePoint. */
  smoothing: number;
  /** 0..1. How much pressure (or, with a mouse, speed) narrows the line. */
  thinning: number;
  /** Taper the start and end of each stroke. */
  taper: boolean;
}

export function defaultDrawStyle(highlighter: boolean): DrawStyleOptions {
  return highlighter
    ? { stroke: 't:accent4', strokeWidth: 'xl', smoothing: 0.5, thinning: 0, taper: false }
    : { stroke: 't:ink', strokeWidth: 'm', smoothing: 0.5, thinning: 0.5, taper: true };
}

export interface DrawTool extends Tool {
  /** Update colour / width for subsequent strokes (UI hooks in here). */
  setStyle(opts: Partial<DrawStyleOptions>): void;
  readonly style: Readonly<DrawStyleOptions>;
}

export function createDrawTool(id: Extract<ToolId, 'draw' | 'highlighter'>): DrawTool {
  const highlighter = id === 'highlighter';
  const style: DrawStyleOptions = defaultDrawStyle(highlighter);

  let drawing = false;
  /** World coords, already stabilised. */
  let points: InkPoint[] = [];
  /** The last RAW sample, for the distance filter. */
  let lastRaw: Vec | null = null;
  let lastT = 0;
  let lastP = 1;
  let lastScreen: Vec | null = null;
  /** Zoom at pen-down: a stroke keeps one width scale even if you zoom mid-stroke. */
  let strokeZoom = 1;

  function shapeStyle(): ShapeStyle {
    return {
      stroke: style.stroke,
      fill: 't:surface',
      fillStyle: 'none',
      strokeWidth: style.strokeWidth,
      dash: 'solid',
      sketchiness: 0,
    };
  }

  function buildShape(world: readonly InkPoint[]): DrawShape {
    const g = strokeGeometry(world);
    return {
      id: '__preview_draw__',
      type: 'draw',
      parent: null,
      index: 'a0',
      x: g.x,
      y: g.y,
      w: g.w,
      h: g.h,
      rotation: 0,
      opacity: highlighter ? HIGHLIGHTER_OPACITY : 1,
      locked: false,
      hidden: false,
      points: g.points,
      style: shapeStyle(),
      widthScale: 1 / Math.max(strokeZoom, 1e-12),
      ink: { thinning: clamp(style.thinning, 0, 1), taper: style.taper },
      highlighter,
      closed: false,
    };
  }

  function reset(editor: Editor): void {
    drawing = false;
    points = [];
    lastScreen = null;
    lastRaw = null;
    editor.renderer.setPreview([]);
  }

  /** Stabilise and store one sample. */
  function addSample(world: Vec, p: number): void {
    const prev = points[points.length - 1];
    const at = prev ? streamlinePoint(prev, world, style.smoothing) : world;
    points.push({ x: at.x, y: at.y, p });
    lastRaw = world;
  }

  function pressureFor(p: Pointer, synth: number): number {
    if (highlighter) return 1;
    if (needsSynthPressure(p)) return synth;
    const prev = points[points.length - 1];
    return prev ? prev.p + (p.pressure - prev.p) * PEN_PRESSURE_EASE : p.pressure;
  }

  /** CSS px per world unit. */
  function zoom(editor: Editor): number {
    const v = editor.renderer.view;
    return v.scale / (v.dpr || 1);
  }

  function ingest(editor: Editor, samples: readonly Pointer[]): void {
    const now = performance.now();
    // Speed over this frame's batch, for mouse pressure synthesis.
    let pathPx = 0;
    let prev = lastScreen;
    for (const s of samples) {
      if (prev) pathPx += Math.hypot(s.screen.x - prev.x, s.screen.y - prev.y);
      prev = s.screen;
    }
    const dt = Math.max(now - lastT, 1);
    const target = speedToPressure(pathPx / dt);
    const endP = smoothPressure(lastP, target);
    lastT = now;
    lastP = endP;

    // Drop samples closer than ~0.5 screen px to the previous one: they only
    // add noise for RDP to clean up later.
    const minDist = 0.5 / Math.max(zoom(editor), 1e-12);
    const n = samples.length;
    let prevScreen = lastScreen;
    for (let i = 0; i < n; i++) {
      const s = samples[i] as Pointer;
      if (lastRaw && Math.hypot(s.world.x - lastRaw.x, s.world.y - lastRaw.y) < minDist) continue;
      // The speed estimate is per FRAME, and frames arrive unevenly, so
      // stepping width by frame made strokes bulge and pinch. Instead ease
      // towards it by distance travelled: width can only change gradually
      // along the line, however jerky the timing was.
      const segPx = prevScreen ? Math.hypot(s.screen.x - prevScreen.x, s.screen.y - prevScreen.y) : 0;
      prevScreen = s.screen;
      const prevP = points[points.length - 1]?.p ?? endP;
      const synth = synthPressureStep(prevP, endP, segPx);
      addSample(s.world, pressureFor(s, synth));
    }
    lastScreen = samples[n - 1]?.screen ?? lastScreen;
    editor.renderer.setPreview([buildShape(points)]);
  }

  return {
    id,
    cursor: 'crosshair',
    oneShot: false,

    get style() {
      return style;
    },
    setStyle(opts) {
      Object.assign(style, opts);
    },

    onExit(editor) {
      if (drawing) reset(editor);
    },

    onPointerDown(editor, p) {
      drawing = true;
      points = [];
      lastRaw = null;
      strokeZoom = zoom(editor);
      lastT = performance.now();
      lastP = highlighter ? 1 : needsSynthPressure(p) ? 0.9 : p.pressure;
      lastScreen = p.screen;
      addSample(p.world, pressureFor(p, lastP));
      editor.renderer.setPreview([buildShape(points)]);
    },

    onPointerMove(editor, p, raw) {
      if (!drawing) return;
      ingest(editor, raw.length > 0 ? raw : [p]);
    },

    onPointerUp(editor, p) {
      if (!drawing) return;
      // Stabilisation trails the pen slightly; finish exactly where it lifted
      // so a line drawn to a point actually reaches it.
      const last = points[points.length - 1];
      if (last && (last.x !== p.world.x || last.y !== p.world.y)) {
        points.push({ x: p.world.x, y: p.world.y, p: last.p });
      }
      const g = strokeGeometry(points);
      // The points are already stabilised, so this only thins them for
      // storage. The tolerance is a fraction of a screen pixel: anything
      // coarser makes curves visibly polygonal.
      const simplified = simplify(g.points, simplifyTolerance(strokeZoom, 0.2));
      const draft = buildShape([]);
      reset(editor);
      if (simplified.length === 0) return;
      // Re-box after simplification: RDP always keeps the endpoints but may
      // drop an extreme point within tolerance, so the box can shrink slightly.
      const re = strokeGeometry(simplified.map((q) => ({ x: q.x + g.x, y: q.y + g.y, p: q.p })));
      editor.store.transact('Draw', (tx) => {
        tx.add({
          type: 'draw',
          x: re.x,
          y: re.y,
          w: re.w,
          h: re.h,
          rotation: 0,
          opacity: draft.opacity,
          locked: false,
          hidden: false,
          points: re.points,
          style: draft.style,
          widthScale: draft.widthScale,
          ink: draft.ink,
          highlighter,
          closed: false,
        } as Partial<DrawShape> & Pick<DrawShape, 'type'>);
      });
    },

    onKeyDown(editor, e) {
      if (e.key === 'Escape' && drawing) {
        reset(editor);
        return true;
      }
      return false;
    },

    onCancel(editor) {
      reset(editor);
    },
  };
}
