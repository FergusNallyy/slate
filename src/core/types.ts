/**
 * Slate — shared type contract.
 *
 * FROZEN. Every module codes against this file. If you are an agent and you need
 * a change here, do NOT edit it: report the needed change back to the director.
 *
 * Coordinate conventions
 * ----------------------
 * - World space is unbounded float64. +x right, +y down.
 * - A shape's (x, y, w, h) is its axis-aligned local box BEFORE rotation.
 *   `rotation` is radians clockwise about the box centre.
 * - (x, y) IS ALWAYS IN WORLD COORDINATES, never relative to `parent`. This is
 *   not a style preference: the renderer reduces `shape.x - view.originX` in
 *   float64 to stay exact far from the origin, and the spatial index buckets on
 *   world bounds. Parent-relative coordinates would break both. `parent` means
 *   grouping, clipping and selection — it is NOT a coordinate frame. The cost
 *   is that moving a frame must move its descendants explicitly.
 * - Nothing outside core/camera.ts may assume world coords are small. Renderers
 *   receive camera-relative values (see ViewState) precisely so precision holds
 *   arbitrarily far from the origin.
 */

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

export type ShapeId = string;
export type PageId = string;
export type BoardId = string;
/** sha1 hex of the asset bytes; the file is `assets/<AssetId>.<ext>`. */
export type AssetId = string;

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export interface Vec {
  x: number;
  y: number;
}

/** Axis-aligned box. w/h are always >= 0. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * A colour is EITHER a palette token (`t:accent3`) resolved per theme, OR a
 * literal `#rrggbb` / `#rrggbbaa`. Prefer tokens: a board authored in dark mode
 * must stay legible in light mode. See ui/theme.ts#resolveColor.
 */
export type Color = `t:${string}` | `#${string}`;

export type StrokeWidth = 's' | 'm' | 'l' | 'xl';
export type DashStyle = 'solid' | 'dashed' | 'dotted';
export type FillStyle = 'none' | 'solid' | 'semi' | 'hachure';
export type FontFamily = 'sans' | 'serif' | 'mono' | 'hand';

export interface ShapeStyle {
  stroke: Color;
  fill: Color;
  fillStyle: FillStyle;
  strokeWidth: StrokeWidth;
  dash: DashStyle;
  /** 0 = ruler-straight, 1 = hand-drawn, 2 = very loose. Deterministic per shape id. */
  sketchiness: 0 | 1 | 2;
}

export interface TextProps {
  text: string;
  font: FontFamily;
  /** In world units, not px. */
  fontSize: number;
  bold: boolean;
  italic: boolean;
  align: 'left' | 'center' | 'right';
  valign: 'top' | 'middle' | 'bottom';
  color: Color;
}

/** One sample from a pointer. `p` is pressure 0..1 (0.5 when the device has none). */
export interface InkPoint {
  x: number;
  y: number;
  p: number;
}

/**
 * A jump target attached to a shape. Following one teleports the camera (and
 * pushes the previous position onto the navigation history, so Back returns).
 * Shapes with a link draw a small badge in their corner.
 */
export type ShapeLink =
  /** Fly to another shape, optionally on another page. */
  | { kind: 'shape'; target: ShapeId; page?: PageId }
  /** Dive into a frame as its own nested space. */
  | { kind: 'frame'; target: ShapeId }
  /** Switch page and restore that page's camera. */
  | { kind: 'page'; target: PageId }
  /** Open externally. Always confirmed before opening. */
  | { kind: 'url'; href: string };

/**
 * Semantic zoom: extra content that fades in once the shape is big enough on
 * screen. Tiers are checked against the shape's on-screen height in CSS px.
 */
export interface DetailTier {
  /** Show once the shape's on-screen height reaches this many CSS px. */
  minPx: number;
  text: string;
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export type ShapeType =
  | 'geo'
  | 'draw'
  | 'text'
  | 'note'
  | 'image'
  | 'line'
  | 'arrow'
  | 'frame'
  | 'group';

export interface ShapeBase {
  id: ShapeId;
  type: ShapeType;
  /** Containing frame or group; null means the page root. */
  parent: ShapeId | null;
  /** Fractional index (core/ids.ts#indexBetween) giving z-order within `parent`. */
  index: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Radians, clockwise, about the centre of (x,y,w,h). */
  rotation: number;
  /** 0..1 */
  opacity: number;
  locked: boolean;
  hidden: boolean;
  /** Ascending by minPx. Optional; most shapes have none. */
  detail?: DetailTier[];
  /** Jump target. Clicking the shape's link badge follows it. */
  link?: ShapeLink;
}

export type GeoKind =
  | 'rect'
  | 'roundRect'
  | 'ellipse'
  | 'triangle'
  | 'diamond'
  | 'pentagon'
  | 'hexagon'
  | 'star'
  | 'cloud'
  | 'cylinder'
  | 'blockArrow'
  | 'speechBubble';

export interface GeoShape extends ShapeBase {
  type: 'geo';
  geo: GeoKind;
  style: ShapeStyle;
  /** Text drawn inside the shape. Empty text means none. */
  label: TextProps;
}

export interface InkParams {
  thinning: number;
  taper: boolean;
}

export interface DrawShape extends ShapeBase {
  type: 'draw';
  /** Local coords relative to (x, y). Simplified on commit. */
  points: InkPoint[];
  style: ShapeStyle;
  /**
   * Multiplies the stroke width the `strokeWidth` token implies.
   *
   * Set to 1/zoom when the stroke is committed, so the pen feels the same
   * thickness on screen whatever the zoom. Without it the width token is a
   * fixed WORLD size, so an `m` pen is a 0.4px hairline when drawn zoomed
   * out and a 40px marker when drawn zoomed in — the same pen producing
   * wildly different marks on one board.
   *
   * The width stays in world units, so a finished stroke still scales with
   * the drawing when you zoom. This only fixes what it is scaled FROM.
   * Absent (older strokes) means 1.
   */
  widthScale?: number;
  /**
   * How the outline responds to pressure, captured from the pen's settings
   * when the stroke was drawn so changing the pen later never restyles old
   * ink. `thinning` 0..1: 0 is a uniform line, 1 lets light pressure take it
   * to nothing. `taper`: taper the ends.
   *
   * Absent (older strokes) means the original behaviour: thinning 0.7, taper
   * unless it is a highlighter.
   */
  ink?: InkParams;
  /** Multiply blend, fat soft stroke. */
  highlighter: boolean;
  /** Closed strokes get filled. */
  closed: boolean;
}

export interface TextShape extends ShapeBase {
  type: 'text';
  props: TextProps;
  /** When true, w tracks the measured text and never wraps. */
  autoWidth: boolean;
}

export interface NoteShape extends ShapeBase {
  type: 'note';
  props: TextProps;
  fill: Color;
}

export interface ImageShape extends ShapeBase {
  type: 'image';
  asset: AssetId;
  naturalW: number;
  naturalH: number;
  /** Normalised 0..1 crop window into the source image. */
  crop: Rect;
}

export type LineKind = 'line' | 'polyline' | 'bezier' | 'polygon';

export interface LineShape extends ShapeBase {
  type: 'line';
  kind: LineKind;
  /** Local coords relative to (x, y). At least 2 points. */
  points: Vec[];
  style: ShapeStyle;
}

export type ArrowHead = 'none' | 'arrow' | 'triangle' | 'dot' | 'diamond' | 'bar';
export type ArrowRouting = 'straight' | 'elbow' | 'curved';

/**
 * An arrow terminal is either a free world point or a binding to another shape.
 * When bound, `anchor` is normalised 0..1 within the target's local box, and
 * `auto` means "recompute the nearest sensible anchor whenever it moves".
 */
export type ArrowTerminal =
  | { kind: 'point'; x: number; y: number }
  | { kind: 'bound'; shape: ShapeId; anchor: Vec; auto: boolean };

export interface ArrowShape extends ShapeBase {
  type: 'arrow';
  start: ArrowTerminal;
  end: ArrowTerminal;
  routing: ArrowRouting;
  startHead: ArrowHead;
  endHead: ArrowHead;
  style: ShapeStyle;
  /** Drawn at the midpoint of the route. Empty text means none. */
  label: TextProps;
  /** Cached route in world coords; derived, recomputed by tools/arrow.ts. */
  route?: Vec[];
}

export type TidyStrategy = 'none' | 'rows' | 'columns' | 'grid' | 'graph' | 'auto';

export interface FrameShape extends ShapeBase {
  type: 'frame';
  name: string;
  background: BackgroundStyle | null;
  fill: Color;
  /** Used by live tidy and by the Tidy menu's "same as frame" option. */
  tidy: TidyStrategy;
  /** When true, live tidy re-runs `tidy` shortly after edits inside this frame. */
  liveTidy: boolean;
  /** Camera restored when you dive into this frame. Null = fit contents. */
  innerCamera: Camera | null;
}

export interface GroupShape extends ShapeBase {
  type: 'group';
}

export type Shape =
  | GeoShape
  | DrawShape
  | TextShape
  | NoteShape
  | ImageShape
  | LineShape
  | ArrowShape
  | FrameShape
  | GroupShape;

/** Narrowing helper for the common "has a .style" case. */
export type StyledShape = GeoShape | DrawShape | LineShape | ArrowShape;

// ---------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------

/**
 * Scale is stored as mantissa x 10^decade (1 <= mantissa < 10) and renormalised
 * every decade, so deep zoom never accumulates float error in one huge number.
 * Use camera.ts#scaleOf — never multiply these out by hand in hot code.
 */
export interface Camera {
  /** World coordinate at the viewport centre. float64, unbounded. */
  cx: number;
  cy: number;
  mantissa: number;
  decade: number;
}

/**
 * What a renderer backend is handed each frame. All geometry passed to a backend
 * is CAMERA-RELATIVE: subtract (originX, originY) in float64 first, then scale.
 * This is what keeps rendering exact a billion units from the origin.
 */
export interface ViewState {
  /** World coord at the viewport's top-left corner. */
  originX: number;
  originY: number;
  /** Device pixels per world unit, already including dpr. */
  scale: number;
  /** Viewport size in CSS px. */
  vw: number;
  vh: number;
  /**
   * Viewport size in DEVICE px (vw * dpr, vh * dpr). Present because `scale` is
   * device-relative while vw/vh are CSS px, and mixing the two silently clips
   * drawing to part of a HiDPI screen. Use dw/dh for anything you compare
   * against a `scale`-derived position.
   */
  dw: number;
  dh: number;
  dpr: number;
  /** World-space rect currently visible, inflated by a small margin. */
  visible: Rect;
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

export interface BackgroundStyle {
  kind: 'none' | 'grid' | 'dots' | 'lines' | 'iso';
  /** Base spacing in world units; the renderer picks the visible decade from this. */
  step: number;
  /** 0..1 — how strongly the pattern reads against the canvas. */
  contrast: number;
}

export interface Page {
  id: PageId;
  name: string;
  shapes: Record<ShapeId, Shape>;
  camera: Camera;
  background: BackgroundStyle;
}

export interface AssetRef {
  id: AssetId;
  /** File extension without the dot, e.g. "png". */
  ext: string;
  w: number;
  h: number;
  bytes: number;
}

/** 2: length-prefixed fractional indices (see core/ids.ts, io/format.ts migration). */
export const DOC_VERSION = 2;

export interface Doc {
  version: number;
  id: BoardId;
  title: string;
  pages: Page[];
  assets: AssetRef[];
  createdAt: number;
  modifiedAt: number;
}

/** Row in `.library.json` — enough to render the gallery without opening boards. */
export interface BoardMeta {
  id: BoardId;
  title: string;
  file: string;
  createdAt: number;
  modifiedAt: number;
  tags: string[];
  favourite: boolean;
  thumb: string | null;
  /**
   * When the thumbnail was generated. Null means there isn't one yet.
   *
   * Separate from `modifiedAt` because thumbnail staleness is its own
   * question: inferring it from the board's modified time regenerates on every
   * save, including saves that changed nothing visible.
   */
  thumbAt?: number | null;
}

// ---------------------------------------------------------------------------
// Mutation
// ---------------------------------------------------------------------------

/**
 * The only way the document changes. History stores these and inverts them; the
 * tile cache reads them to decide which tiles to invalidate.
 */
export type Patch =
  | { op: 'add'; page: PageId; shape: Shape }
  | { op: 'remove'; page: PageId; shape: Shape }
  | {
      op: 'update';
      page: PageId;
      id: ShapeId;
      /** Only the changed keys, with their prior values. */
      before: Partial<Shape>;
      after: Partial<Shape>;
    }
  | { op: 'camera'; page: PageId; before: Camera; after: Camera }
  | { op: 'page'; before: Page | null; after: Page | null; at: number }
  | { op: 'doc'; before: Partial<Doc>; after: Partial<Doc> };

export interface Transaction {
  /** Shown in the undo tooltip, e.g. "Tidy up", "Draw". */
  label: string;
  patches: Patch[];
  /** Transactions sharing a non-null key inside the coalesce window merge. */
  coalesceKey: string | null;
  at: number;
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface Pointer {
  /** World coords of the pointer. */
  world: Vec;
  /** CSS px within the viewport. */
  screen: Vec;
  pressure: number;
  tiltX: number;
  tiltY: number;
  type: 'mouse' | 'pen' | 'touch';
  buttons: number;
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
}

export type ToolId =
  | 'select'
  | 'hand'
  | 'draw'
  | 'highlighter'
  | 'eraser'
  | 'geo'
  | 'line'
  | 'arrow'
  | 'text'
  | 'note'
  | 'frame'
  | 'image'
  | 'laser'
  | 'eyedropper'
  | 'measure';
