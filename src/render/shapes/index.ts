/**
 * ShapeUtil registry — the contract between the renderer, the tools and each
 * shape type.
 *
 * FROZEN interface; the registry body below is filled in by the `shapes` agent
 * as each util lands. Report needed interface changes to the director.
 *
 * Every util works in LOCAL units: (0,0) to (shape.w, shape.h). Never read
 * shape.x / shape.y inside draw() or hitTest() — see backends/types.ts for why.
 */

import type { Painter } from '@/render/backends/types';
import type { ColorResolver } from '@/render/backends/types';
import type { Rect, Shape, ShapeType, Vec, ViewState } from '@/core/types';

export interface DrawContext {
  view: ViewState;
  /** Palette token -> CSS colour for the active theme. */
  resolve: ColorResolver;
  /**
   * The shape's on-screen height in CSS px. Drives semantic-zoom detail tiers
   * and lets a util skip work it knows is invisible.
   */
  onScreenPx: number;
  /** True while this shape is in the selection (some utils dim their label). */
  selected: boolean;
  /** Monotonic ms, for anything animated (laser trails, detail cross-fades). */
  now: number;
}

export interface ResizeOpts {
  /** Which handle is being dragged. */
  handle: 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
  /** Shift held — util should preserve its natural aspect. */
  lockAspect: boolean;
  /** Original shape at gesture start, for proportional interior scaling. */
  initial: Shape;
}

export interface ShapeUtil<T extends Shape = Shape> {
  readonly type: ShapeType;

  /** A new shape of this type, minus the fields the store assigns. */
  defaults(): Omit<T, 'id' | 'index' | 'parent'>;

  /**
   * World-space axis-aligned bounds INCLUDING rotation and stroke width. The
   * spatial index and culling use this, so it must never under-report.
   */
  bounds(shape: T): Rect;

  /** Draw in local units. Must not mutate `shape`. */
  draw(shape: T, p: Painter, ctx: DrawContext): void;

  /**
   * `local` is the pointer already transformed into the shape's local space.
   * `tolerance` is in local units and already scaled for the current zoom, so a
   * thin line stays grabbable when zoomed out.
   */
  hitTest(shape: T, local: Vec, tolerance: number): boolean;

  /** True when the shape's area (not just its outline) should be hit. */
  readonly filled: boolean;

  /**
   * Partial update applying a resize.
   *
   * `next` is the new WORLD box (unrotated x/y/w/h) — the one exception to this
   * interface's local-units rule, because the caller computes it in world space
   * and the result is written straight onto the shape, whose x/y are world.
   * The caller merges {x,y,w,h} first and then this partial on top, so a util
   * only needs to return the extra fields it wants to adjust (interior points,
   * font size, and so on); returning the box unchanged is also fine.
   */
  resize(shape: T, next: Rect, opts: ResizeOpts): Partial<T>;

  /** Arrow binding anchors in normalised 0..1 local space. */
  anchors(shape: T): Vec[];

  /** Whether double-click opens a text editor on this shape. */
  readonly canEditText: boolean;

  /** Emit SVG for io/export.ts. Local units; the caller wraps the transform. */
  toSvg(shape: T, resolve: ColorResolver): string;
}

const registry = new Map<ShapeType, ShapeUtil<never>>();

export function registerShapeUtil<T extends Shape>(util: ShapeUtil<T>): void {
  registry.set(util.type, util as unknown as ShapeUtil<never>);
}

export function getShapeUtil(type: ShapeType): ShapeUtil<never> {
  const util = registry.get(type);
  if (!util) throw new Error(`No ShapeUtil registered for "${type}"`);
  return util;
}

export function hasShapeUtil(type: ShapeType): boolean {
  return registry.has(type);
}

/** Convenience wrapper that narrows for callers holding a concrete Shape. */
export function utilFor(shape: Shape): ShapeUtil<never> {
  return getShapeUtil(shape.type);
}
