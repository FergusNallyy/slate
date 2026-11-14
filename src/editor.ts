/**
 * Editor — the object every tool, panel and command is handed.
 *
 * FROZEN. Owned by the director. This is the seam between the waves: Wave 1
 * builds what it depends on, Waves 2-5 consume it.
 *
 * It owns nothing itself; it wires together store, history, renderer, tools,
 * theme and selection, and exposes the handful of operations that cut across
 * all of them (selection, zoom commands, frame diving).
 */

import type { Camera, Rect, Shape, ShapeId, ToolId, Vec } from '@/core/types';
import type { Store } from '@/core/store';
import type { History } from '@/core/history';
import type { Renderer } from '@/render/renderer';
import type { ToolManager } from '@/tools/ToolManager';
import type { Theme } from '@/ui/theme';

export interface Selection {
  readonly ids: readonly ShapeId[];
  readonly shapes: readonly Shape[];
  /** World AABB of everything selected. Null when empty. */
  readonly bounds: Rect | null;
  /**
   * Shared rotation when every selected shape agrees, else 0 — the transform
   * handles follow a single rotated box in that case and an AABB otherwise.
   */
  readonly rotation: number;
  readonly isEmpty: boolean;

  set(ids: readonly ShapeId[]): void;
  add(ids: readonly ShapeId[]): void;
  remove(ids: readonly ShapeId[]): void;
  toggle(id: ShapeId): void;
  clear(): void;
  selectAll(): void;
  has(id: ShapeId): boolean;
  subscribe(fn: () => void): () => void;
}

/**
 * One level of frame diving. The root level has `frame: null`. Diving pushes a
 * level; Escape or a breadcrumb pops back, restoring the camera you left.
 */
export interface NavLevel {
  frame: ShapeId | null;
  name: string;
  /** Camera to restore when returning to this level. */
  camera: Camera;
}

export interface Editor {
  readonly store: Store;
  readonly history: History;
  readonly renderer: Renderer;
  readonly tools: ToolManager;
  readonly theme: Theme;
  readonly selection: Selection;

  /**
   * The canvas host element. Overlays that must sit on top of the canvas —
   * the text editor, drag ghosts — mount into this rather than hunting for it
   * in the DOM.
   */
  readonly host: HTMLElement;

  /** Viewport size in CSS px. */
  readonly vw: number;
  readonly vh: number;

  // -- camera ------------------------------------------------------------
  readonly camera: Camera;
  setCamera(cam: Camera, opts?: { animate?: boolean }): void;
  zoomTo(scale: number, anchor?: Vec): void;
  zoomToFit(padding?: number): void;
  zoomToSelection(padding?: number): void;
  zoomToShapes(ids: readonly ShapeId[], padding?: number): void;
  resetZoom(): void;

  // -- not getting lost --------------------------------------------------
  //
  // An infinite canvas needs these or it becomes unusable the first time you
  // pan into empty space. Implementation lives in core/navigation.ts.

  /**
   * Browser-style Back/Forward over JUMPS. Plain panning is never recorded.
   * Distinct from `history`, which is undo/redo of document edits — moving the
   * camera must never be undoable, and editing must never be "Back"-able.
   */
  readonly cameraHistory: import('@/core/navigation').CameraHistory;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;

  /**
   * Fly to the nearest cluster of shapes and select it. With
   * `skipVisible: true` it skips whatever is already on screen, so repeated
   * presses tour the board instead of re-centring where you already are.
   * Returns false when the page is empty.
   */
  findNearestWork(opts?: { skipVisible?: boolean }): boolean;

  /** Follow a shape's `link`, pushing the departure point onto Back. */
  followLink(id: ShapeId): void;
  /** Attach (or with null, clear) a shape's jump target. */
  setLink(id: ShapeId, link: import('@/core/types').ShapeLink | null): void;

  /** Fly the camera, recording the departure point so Back returns here. */
  jumpTo(camera: Camera, label: string): void;

  // -- frame diving (semantic nesting) -----------------------------------
  /** Innermost first is `at(0)`; index 0 is always the page root. */
  readonly nav: readonly NavLevel[];
  /** The frame currently dived into, or null at the page root. */
  readonly currentFrame: ShapeId | null;
  diveInto(frame: ShapeId): void;
  popLevel(): void;
  goToLevel(depth: number): void;

  // -- convenience used across tools and commands ------------------------
  setTool(id: ToolId): void;
  /** Topmost shape hit at a world point, honouring locks, hidden and nav level. */
  hitTest(world: Vec, opts?: { tolerancePx?: number; ignore?: readonly ShapeId[] }): Shape | null;
  /** Shapes intersecting (or fully inside) a world rect, in z-order. */
  hitTestArea(area: Rect, opts?: { contained?: boolean }): Shape[];

  /** Run `fn` as one undo entry. Sugar over history.batch. */
  batch<T>(label: string, fn: () => T): T;

  /**
   * Undo / redo. Prefer these over `history.undo()` directly: they settle any
   * in-flight layout animation first, which is what stops an undo during a
   * tidy from skipping the tidy and undoing the operation before it.
   */
  undo(): void;
  redo(): void;

  /** Transient banner, e.g. "Tidied 42 shapes". */
  toast(message: string): void;

  dispose(): void;
}
