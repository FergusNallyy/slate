/**
 * Contextual style panel: edits the style of the current selection.
 *
 * Two layers, kept separate on purpose:
 *  - Pure logic (exported, unit-tested): which control groups a selection
 *    supports, the common or mixed value of each property, the per-shape patch
 *    a change produces, and the structural actions.
 *  - mountStylesPanel(): builds the DOM once and updates it in place. It never
 *    rebuilds on selection or drag, so a focused slider keeps its focus.
 *
 * Mixed values are never shown as the first shape's value. A mixed control
 * highlights no option and shows a "Mixed" label. A change writes only the key
 * that changed, to every selected shape, so an unrelated edit never flattens
 * the others to a single value.
 */

import type {
  Camera,
  Color,
  DashStyle,
  FillStyle,
  FontFamily,
  Shape,
  ShapeId,
  ShapeStyle,
  ShapeType,
  StrokeWidth,
  TextProps,
} from '@/core/types';
import type { Editor } from '@/editor';
import { worldToScreen } from '@/core/camera';
import { byIndex } from '@/core/ids';
import { clamp } from '@/core/geometry';
import { PALETTE_TOKENS } from '@/ui/theme';
import './styles-panel.css';

// ---------------------------------------------------------------------------
// Control groups: which controls a shape type supports
// ---------------------------------------------------------------------------

export type ControlGroup = 'stroke' | 'fillColor' | 'fillStyle' | 'text' | 'opacity';

function groupSet(...groups: ControlGroup[]): ReadonlySet<ControlGroup> {
  return new Set(groups);
}

const FILLED_LINEAR = groupSet('stroke', 'fillColor', 'fillStyle', 'opacity');

const GROUPS: Record<ShapeType, ReadonlySet<ControlGroup>> = {
  geo: groupSet('stroke', 'fillColor', 'fillStyle', 'text', 'opacity'),
  draw: FILLED_LINEAR,
  line: FILLED_LINEAR,
  arrow: groupSet('stroke', 'text', 'opacity'),
  text: groupSet('text', 'opacity'),
  note: groupSet('fillColor', 'text', 'opacity'),
  image: groupSet('opacity'),
  frame: groupSet('fillColor', 'opacity'),
  group: groupSet('opacity'),
};

/**
 * The control groups shown for a selection: the INTERSECTION of what each
 * selected type supports. A sticky note plus an arrow shows text and opacity,
 * never a panel full of controls that do nothing to one of them.
 */
export function controlGroupsFor(types: readonly ShapeType[]): ReadonlySet<ControlGroup> {
  let out: Set<ControlGroup> | null = null;
  for (const t of types) {
    const supported = GROUPS[t];
    if (out === null) {
      out = new Set(supported);
    } else {
      for (const g of out) if (!supported.has(g)) out.delete(g);
    }
  }
  return out ?? new Set();
}

// ---------------------------------------------------------------------------
// Style values
// ---------------------------------------------------------------------------

export interface StyleValues {
  stroke: Color;
  strokeWidth: StrokeWidth;
  dash: DashStyle;
  sketchiness: 0 | 1 | 2;
  fill: Color;
  fillStyle: FillStyle;
  opacity: number;
  font: FontFamily;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  align: TextProps['align'];
}

export type StyleKey = keyof StyleValues;
export type StyleChanges = Partial<StyleValues>;

const KEY_GROUP: Record<StyleKey, ControlGroup> = {
  stroke: 'stroke',
  strokeWidth: 'stroke',
  dash: 'stroke',
  sketchiness: 'stroke',
  fill: 'fillColor',
  fillStyle: 'fillStyle',
  opacity: 'opacity',
  font: 'text',
  fontSize: 'text',
  bold: 'text',
  italic: 'text',
  align: 'text',
};

const GROUP_KEYS: Record<ControlGroup, readonly StyleKey[]> = {
  stroke: ['stroke', 'strokeWidth', 'dash', 'sketchiness'],
  fillColor: ['fill'],
  fillStyle: ['fillStyle'],
  text: ['font', 'fontSize', 'bold', 'italic', 'align'],
  opacity: ['opacity'],
};

const STYLE_KEYS = Object.keys(KEY_GROUP) as StyleKey[];

/** Shapes whose style lives in `style`. */
function styleOf(s: Shape): ShapeStyle | null {
  switch (s.type) {
    case 'geo':
    case 'draw':
    case 'line':
    case 'arrow':
      return s.style;
    default:
      return null;
  }
}

/** Shapes that carry text, and the TextProps they edit. */
function textOf(s: Shape): TextProps | null {
  switch (s.type) {
    case 'geo':
    case 'arrow':
      return s.label;
    case 'text':
    case 'note':
      return s.props;
    default:
      return null;
  }
}

/** Where the text lives on the shape: geo and arrow use `label`, the rest `props`. */
function textKey(s: Shape): 'label' | 'props' {
  return s.type === 'geo' || s.type === 'arrow' ? 'label' : 'props';
}

/** Fill colour. Notes and frames keep it top-level; styled shapes keep it in `style`. */
function fillOf(s: Shape): Color | null {
  switch (s.type) {
    case 'geo':
    case 'draw':
    case 'line':
      return s.style.fill;
    case 'note':
    case 'frame':
      return s.fill;
    default:
      return null;
  }
}

/** The value of every property this shape carries. Missing keys are not applicable. */
export function readValues(s: Shape): Partial<StyleValues> {
  const out: Partial<StyleValues> = { opacity: s.opacity };
  const style = styleOf(s);
  if (style) {
    out.stroke = style.stroke;
    out.strokeWidth = style.strokeWidth;
    out.dash = style.dash;
    out.sketchiness = style.sketchiness;
    out.fillStyle = style.fillStyle;
  }
  const fill = fillOf(s);
  if (fill !== null) out.fill = fill;
  const text = textOf(s);
  if (text) {
    out.font = text.font;
    out.fontSize = text.fontSize;
    out.bold = text.bold;
    out.italic = text.italic;
    out.align = text.align;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Common and mixed values
// ---------------------------------------------------------------------------

export interface Common<T> {
  /** The shared value, or null when the values disagree or there are none. */
  readonly value: T | null;
  /** True only when at least two values disagree. */
  readonly mixed: boolean;
}

/** All equal: that value. Disagree: mixed, with no value. Empty: nothing to show. */
export function commonValue<T>(values: readonly T[]): Common<T> {
  if (values.length === 0) return { value: null, mixed: false };
  const first = values[0] as T;
  for (const v of values) {
    if (v !== first) return { value: null, mixed: true };
  }
  return { value: first, mixed: false };
}

export type Summary = Partial<{ [K in StyleKey]: Common<StyleValues[K]> }>;

/**
 * The common or mixed value of every key in `groups`, across `shapes`.
 * Keys outside `groups` are omitted, so a control hidden by the intersection
 * rule never reports a value it cannot act on.
 */
export function summarize(shapes: readonly Shape[], groups: ReadonlySet<ControlGroup>): Summary {
  const out: Record<string, Common<unknown>> = {};
  for (const key of STYLE_KEYS) {
    if (!groups.has(KEY_GROUP[key])) continue;
    const values: unknown[] = [];
    for (const s of shapes) {
      const v = readValues(s)[key];
      if (v !== undefined) values.push(v);
    }
    if (values.length > 0) out[key] = commonValue(values);
  }
  return out as Summary;
}

// ---------------------------------------------------------------------------
// Patches
// ---------------------------------------------------------------------------

/**
 * The partial update one change makes to one shape. Returns null when the
 * shape does not support any of the changed keys. Only changed keys are
 * written, so no other property is touched.
 */
export function patchFor(shape: Shape, changes: StyleChanges): Partial<Shape> | null {
  const allowed = GROUPS[shape.type];
  const out: Record<string, unknown> = {};
  const style = styleOf(shape);
  const styleDelta: Record<string, unknown> = {};
  const textDelta: Record<string, unknown> = {};

  for (const key of STYLE_KEYS) {
    const v = changes[key];
    if (v === undefined || !allowed.has(KEY_GROUP[key])) continue;
    if (key === 'opacity') {
      out.opacity = v;
    } else if (key === 'fill') {
      if (shape.type === 'note' || shape.type === 'frame') out.fill = v;
      else if (style) styleDelta.fill = v;
    } else if (KEY_GROUP[key] === 'text') {
      textDelta[key] = v;
    } else if (style) {
      styleDelta[key] = v;
    }
  }

  if (style && Object.keys(styleDelta).length > 0) {
    out.style = { ...style, ...styleDelta };
  }
  const text = textOf(shape);
  if (text && Object.keys(textDelta).length > 0) {
    out[textKey(shape)] = { ...text, ...textDelta };
  }
  return Object.keys(out).length > 0 ? (out as Partial<Shape>) : null;
}

// ---------------------------------------------------------------------------
// Applying changes: one transaction, one undo entry
// ---------------------------------------------------------------------------

function liveShapes(editor: Editor, ids: readonly ShapeId[]): Shape[] {
  const out: Shape[] = [];
  for (const id of ids) {
    const s = editor.store.get(id);
    if (s) out.push(s);
  }
  return out;
}

/**
 * Apply `build` to every selected shape as ONE transaction, returning how many
 * shapes changed.
 *
 * Discrete changes go through editor.batch. A `coalesceKey` (slider drags)
 * must reach the store directly: editor.batch does not forward it, so
 * the merge window in history would never see it. Such calls run as a plain
 * transaction, and history merges them into one entry while they share the key.
 */
export function mutateSelection(
  editor: Editor,
  label: string,
  ids: readonly ShapeId[],
  build: (s: Shape) => Partial<Shape> | null,
  coalesceKey: string | null = null,
): number {
  const store = editor.store;
  const run = (): number =>
    store.transact(
      label,
      (tx) => {
        let changed = 0;
        for (const id of ids) {
          const s = store.get(id);
          if (!s) continue;
          const patch = build(s);
          if (!patch) continue;
          tx.update(id, patch);
          changed += 1;
        }
        return changed;
      },
      { coalesceKey },
    );
  return coalesceKey === null ? editor.batch(label, run) : run();
}

/** Apply a style change to every selected shape that supports it. */
export function applyStyle(
  editor: Editor,
  ids: readonly ShapeId[],
  changes: StyleChanges,
  label: string,
  coalesceKey: string | null = null,
): number {
  return mutateSelection(editor, label, ids, (s) => patchFor(s, changes), coalesceKey);
}

export type Order = 'front' | 'back' | 'forward' | 'backward';

/**
 * Change z-order for the selection, keeping the selected shapes' relative
 * order. The processing direction is chosen so one shape never leapfrogs
 * another selected shape.
 */
export function reorderSelection(editor: Editor, ids: readonly ShapeId[], to: Order): number {
  const store = editor.store;
  const shapes = liveShapes(editor, ids).sort(byIndex);
  // front / backward: lowest first. back / forward: topmost first.
  const ordered = to === 'front' || to === 'backward' ? shapes : [...shapes].reverse();
  if (ordered.length === 0) return 0;
  return editor.batch('Reorder', () =>
    store.transact('Reorder', (tx) => {
      for (const s of ordered) tx.reorder(s.id, to);
      return ordered.length;
    }),
  );
}

/** Lock or hide the selection. If every shape already has the flag, clear it. */
export function toggleFlag(editor: Editor, ids: readonly ShapeId[], flag: 'locked' | 'hidden'): number {
  const shapes = liveShapes(editor, ids);
  const target = !shapes.every((s) => s[flag]);
  const label = flag === 'locked' ? (target ? 'Lock' : 'Unlock') : target ? 'Hide' : 'Show';
  return mutateSelection(editor, label, ids, (s) => (s[flag] === target ? null : ({ [flag]: target } as Partial<Shape>)));
}

const DUPLICATE_OFFSET = 24;

function hasSelectedAncestor(editor: Editor, id: ShapeId, selected: ReadonlySet<ShapeId>): boolean {
  let cur = editor.store.get(id)?.parent ?? null;
  while (cur !== null) {
    if (selected.has(cur)) return true;
    cur = editor.store.get(cur)?.parent ?? null;
  }
  return false;
}

/**
 * Duplicate the selection, with descendants, offset so the copy is visible.
 * Only top-level selected shapes are copied as roots, so a frame and its
 * selected child are not copied twice. Selects the copies.
 */
export function duplicateSelection(editor: Editor, ids: readonly ShapeId[]): ShapeId[] {
  const store = editor.store;
  const selected = new Set(ids);
  const roots = ids.filter((id) => !hasSelectedAncestor(editor, id, selected));
  const created = editor.batch('Duplicate', () =>
    store.transact('Duplicate', (tx) => {
      const out: ShapeId[] = [];
      for (const root of roots) {
        if (!store.get(root)) continue;
        const remap = new Map<ShapeId, ShapeId>();
        for (const s of store.withDescendants(root)) {
          const copy = structuredClone(s) as Partial<Shape> & { id?: ShapeId; index?: string };
          delete copy.id;
          delete copy.index;
          const parent = s.parent === null ? null : (remap.get(s.parent) ?? s.parent);
          const added = tx.add({
            ...copy,
            type: s.type,
            parent,
            x: s.x + DUPLICATE_OFFSET,
            y: s.y + DUPLICATE_OFFSET,
          } as Partial<Shape> & Pick<Shape, 'type'>);
          remap.set(s.id, added.id);
          if (s.id === root) out.push(added.id);
        }
      }
      return out;
    }),
  );
  if (created.length > 0) editor.selection.set(created);
  return created;
}

// ---------------------------------------------------------------------------
// Hex colours
// ---------------------------------------------------------------------------

/** Accepts #rrggbb or #rrggbbaa, any case. Returns the lower-case form, or null. */
export function normaliseHex(input: string): string | null {
  const v = input.trim();
  return /^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(v) ? v.toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

export interface StylesPanel {
  readonly el: HTMLElement;
  /** Hide the panel until the user asks for it back. */
  collapse(): void;
  /** Show it again; it reappears whenever something is selected. */
  expand(): void;
  readonly collapsed: boolean;
  dispose(): void;
}

/**
 * Remembered across sessions: someone who closes the style panel means it,
 * and having it reappear on the next launch is the kind of small disobedience
 * that makes an app feel like it is not listening.
 */
const COLLAPSED_KEY = 'slate.stylesPanel.collapsed';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(v: boolean): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, v ? '1' : '0');
  } catch {
    /* restricted context; the preference is simply not remembered */
  }
}

const PANEL_WIDTH = 240;
const PANEL_GAP = 12;

type Sync = (sum: Summary, shapes: readonly Shape[]) => void;
type Option<T> = readonly [value: T, text: string, name: string];

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(doc: Document, text: string, label: string, cls = 'sp-btn'): HTMLButtonElement {
  const b = el(doc, 'button', cls, text);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.title = label;
  return b;
}

const STROKE_WIDTHS: ReadonlyArray<Option<StrokeWidth>> = [
  ['s', 'S', 'Small'],
  ['m', 'M', 'Medium'],
  ['l', 'L', 'Large'],
  ['xl', 'XL', 'Extra large'],
];
const DASHES: ReadonlyArray<Option<DashStyle>> = [
  ['solid', 'Solid', 'Solid'],
  ['dashed', 'Dashed', 'Dashed'],
  ['dotted', 'Dotted', 'Dotted'],
];
const SKETCHINESS: ReadonlyArray<Option<0 | 1 | 2>> = [
  [0, 'Clean', 'Clean'],
  [1, 'Sketch', 'Sketchy'],
  [2, 'Loose', 'Very loose'],
];
const FILL_STYLES: ReadonlyArray<Option<FillStyle>> = [
  ['none', 'None', 'No fill'],
  ['solid', 'Solid', 'Solid'],
  ['semi', 'Semi', 'Semi-transparent'],
  ['hachure', 'Hatch', 'Hatched'],
];
const ALIGNS: ReadonlyArray<Option<TextProps['align']>> = [
  ['left', 'L', 'Align left'],
  ['center', 'C', 'Align centre'],
  ['right', 'R', 'Align right'],
];
const FONTS: ReadonlyArray<readonly [FontFamily, string]> = [
  ['sans', 'Sans'],
  ['serif', 'Serif'],
  ['mono', 'Mono'],
  ['hand', 'Hand'],
];

/**
 * Mount the style panel into `host`, which must be the positioned canvas
 * viewport (its size is editor.vw x editor.vh). The panel is hidden while the
 * selection is empty.
 */
export function mountStylesPanel(editor: Editor, host: HTMLElement): StylesPanel {
  const doc = host.ownerDocument;
  const win: Window = doc.defaultView ?? window;

  const root = el(doc, 'div', 'styles-panel');
  root.hidden = true;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Shape style');

  let collapsed = readCollapsed();

  // Close button. Sits in its own header row so it never overlaps a control.
  const header = el(doc, 'div', 'sp-titlebar');
  const title = el(doc, 'span', 'sp-title', 'Style');
  const closeBtn = el(doc, 'button', 'sp-close') as HTMLButtonElement;
  closeBtn.type = 'button';
  closeBtn.textContent = '×';
  closeBtn.title = 'Hide the style panel';
  closeBtn.setAttribute('aria-label', 'Hide the style panel');
  header.append(title, closeBtn);
  root.append(header);

  // Closing something with no way back is a trap, so collapsing leaves a small
  // chip behind rather than making the panel unreachable.
  const reopen = el(doc, 'button', 'sp-reopen') as HTMLButtonElement;
  reopen.type = 'button';
  reopen.textContent = 'Style';
  reopen.title = 'Show the style panel';
  reopen.setAttribute('aria-label', 'Show the style panel');
  reopen.hidden = true;
  host.append(reopen);

  const syncers: Sync[] = [];
  const sections: Array<{ group: ControlGroup | null; root: HTMLElement; mixed: HTMLElement }> = [];

  function section(group: ControlGroup | null, title: string): HTMLElement {
    const sec = el(doc, 'section', 'sp-group');
    sec.dataset.group = group ?? 'structure';
    const heading = el(doc, 'h3', 'sp-heading', title);
    const mixed = el(doc, 'span', 'sp-mixed', 'Mixed');
    heading.append(mixed);
    sec.append(heading);
    sections.push({ group, root: sec, mixed });
    root.append(sec);
    return sec;
  }

  /** Apply to the selection as it is at click time. */
  function applyTo(label: string, changes: StyleChanges, coalesceKey: string | null = null): void {
    const ids = [...editor.selection.ids];
    if (ids.length === 0) return;
    applyStyle(editor, ids, changes, label, coalesceKey);
  }

  // -- colour: palette swatches plus a hex input ------------------------------

  function colourControl(sec: HTMLElement, label: string, key: 'stroke' | 'fill'): void {
    const row = el(doc, 'div', 'sp-row');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', label);
    const swatches = PALETTE_TOKENS.map((name) => {
      const b = el(doc, 'button', 'sp-swatch');
      b.type = 'button';
      b.style.setProperty('--sw', `var(--t-${name})`);
      b.setAttribute('aria-label', `${label}: ${name}`);
      b.setAttribute('aria-pressed', 'false');
      b.title = name;
      b.addEventListener('click', () => applyTo(label, { [key]: `t:${name}` } as StyleChanges));
      row.append(b);
      return { name, b };
    });

    const hex = el(doc, 'input', 'sp-hex');
    hex.type = 'text';
    hex.spellcheck = false;
    hex.maxLength = 9;
    hex.setAttribute('aria-label', `${label}, hex value`);
    const commitHex = (): void => {
      const v = normaliseHex(hex.value);
      hex.setAttribute('aria-invalid', String(v === null));
      if (v !== null) applyTo(label, { [key]: v } as StyleChanges);
    };
    hex.addEventListener('change', commitHex);
    hex.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitHex();
      }
    });

    sec.append(row, hex);
    syncers.push((sum) => {
      const c = sum[key] as Common<Color> | undefined;
      const mixed = c?.mixed === true;
      const value = c?.value ?? null;
      for (const { name, b } of swatches) {
        b.setAttribute('aria-pressed', String(!mixed && value === `t:${name}`));
      }
      // A theme colour is shown by its pressed swatch; its token name means nothing to people.
      hex.placeholder = mixed ? 'Mixed' : 'Custom #rrggbb';
      if (doc.activeElement !== hex) {
        hex.value = !mixed && value !== null && value.startsWith('#') ? value : '';
      }
    });
  }

  // -- segmented option groups ---------------------------------------------

  function segmented<T extends string | number>(
    sec: HTMLElement,
    label: string,
    key: StyleKey,
    options: ReadonlyArray<Option<T>>,
    apply: (v: T) => void,
  ): void {
    const row = el(doc, 'div', 'sp-row');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', label);
    const buttons = options.map(([value, text, name]) => {
      const b = button(doc, text, `${label}: ${name}`);
      b.addEventListener('click', () => apply(value));
      row.append(b);
      return { value, b };
    });
    sec.append(row);
    syncers.push((sum) => {
      const c = sum[key] as unknown as Common<T> | undefined;
      for (const { value, b } of buttons) {
        b.setAttribute('aria-pressed', String(c !== undefined && !c.mixed && c.value === value));
      }
    });
  }

  // -- Stroke -------------------------------------------------------------

  const strokeSec = section('stroke', 'Stroke');
  colourControl(strokeSec, 'Stroke colour', 'stroke');
  segmented(strokeSec, 'Stroke width', 'strokeWidth', STROKE_WIDTHS, (v) =>
    applyTo('Stroke width', { strokeWidth: v }),
  );
  segmented(strokeSec, 'Dash', 'dash', DASHES, (v) => applyTo('Dash', { dash: v }));
  segmented(strokeSec, 'Sketchiness', 'sketchiness', SKETCHINESS, (v) => applyTo('Sketchiness', { sketchiness: v }));

  // -- Fill -----------------------------------------------------------------

  const fillSec = section('fillColor', 'Fill');
  colourControl(fillSec, 'Fill colour', 'fill');

  const fillStyleSec = section('fillStyle', 'Fill style');
  segmented(fillStyleSec, 'Fill style', 'fillStyle', FILL_STYLES, (v) => applyTo('Fill style', { fillStyle: v }));

  // -- Text -----------------------------------------------------------------

  const textSec = section('text', 'Text');
  const fontRow = el(doc, 'div', 'sp-row');
  const fontSel = el(doc, 'select', 'sp-select');
  fontSel.setAttribute('aria-label', 'Font family');
  const mixedFont = el(doc, 'option', undefined, 'Mixed');
  mixedFont.value = '';
  mixedFont.disabled = true;
  fontSel.append(mixedFont);
  for (const [value, text] of FONTS) {
    const o = el(doc, 'option', undefined, text);
    o.value = value;
    fontSel.append(o);
  }
  fontSel.addEventListener('change', () => applyTo('Font', { font: fontSel.value as FontFamily }));

  const sizeInput = el(doc, 'input', 'sp-number');
  sizeInput.type = 'number';
  sizeInput.min = '6';
  sizeInput.max = '400';
  sizeInput.step = '1';
  sizeInput.setAttribute('aria-label', 'Font size');
  sizeInput.addEventListener('change', () => {
    const n = Number(sizeInput.value);
    if (Number.isFinite(n) && n > 0) applyTo('Font size', { fontSize: clamp(n, 6, 400) });
  });
  sizeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sizeInput.blur();
  });
  fontRow.append(fontSel, sizeInput);
  textSec.append(fontRow);

  const toggleRow = el(doc, 'div', 'sp-row');
  const boldBtn = button(doc, 'B', 'Bold', 'sp-btn sp-bold');
  const italicBtn = button(doc, 'I', 'Italic', 'sp-btn sp-italic');
  const toggleText = (key: 'bold' | 'italic', label: string): void => {
    // Mixed or off -> on; on -> off. Mixed never reads as "on" for the first shape.
    const cur = summarize(editor.selection.shapes, groupSet('text'))[key] as Common<boolean> | undefined;
    applyTo(label, { [key]: cur?.value !== true } as StyleChanges);
  };
  boldBtn.addEventListener('click', () => toggleText('bold', 'Bold'));
  italicBtn.addEventListener('click', () => toggleText('italic', 'Italic'));
  toggleRow.append(boldBtn, italicBtn);
  textSec.append(toggleRow);
  segmented(textSec, 'Alignment', 'align', ALIGNS, (v) => applyTo('Alignment', { align: v }));

  syncers.push((sum) => {
    const font = sum.font as Common<FontFamily> | undefined;
    if (doc.activeElement !== fontSel) {
      fontSel.value = font && !font.mixed && font.value !== null ? font.value : '';
    }
    mixedFont.hidden = !(font?.mixed === true);
    const size = sum.fontSize as Common<number> | undefined;
    sizeInput.placeholder = size?.mixed === true ? 'Mixed' : '';
    if (doc.activeElement !== sizeInput) {
      sizeInput.value = size && !size.mixed && size.value !== null ? String(size.value) : '';
    }
    for (const [btnEl, key] of [
      [boldBtn, 'bold'],
      [italicBtn, 'italic'],
    ] as const) {
      const c = sum[key] as Common<boolean> | undefined;
      btnEl.setAttribute('aria-pressed', c?.mixed ? 'mixed' : String(c?.value === true));
    }
  });

  // -- Opacity ----------------------------------------------------------------

  const opacitySec = section('opacity', 'Opacity');
  const opacityRow = el(doc, 'div', 'sp-row sp-range-row');
  const range = el(doc, 'input', 'sp-range');
  range.type = 'range';
  range.min = '0';
  range.max = '100';
  range.step = '1';
  range.setAttribute('aria-label', 'Opacity');
  const output = el(doc, 'output', 'sp-output');
  range.addEventListener('input', () => {
    const ids = editor.selection.ids.join(',');
    applyTo('Opacity', { opacity: Number(range.value) / 100 }, `style:opacity:${ids}`);
  });
  opacityRow.append(range, output);
  opacitySec.append(opacityRow);
  syncers.push((sum) => {
    const c = sum.opacity as Common<number> | undefined;
    if (c?.mixed) {
      output.textContent = 'Mixed';
      range.setAttribute('aria-valuetext', 'Mixed');
    } else if (c?.value !== undefined && c.value !== null) {
      const pct = Math.round(c.value * 100);
      output.textContent = `${pct}%`;
      range.removeAttribute('aria-valuetext');
      if (doc.activeElement !== range) range.value = String(pct);
    }
  });

  // -- Arrange: structural actions (always shown when something is selected) ---

  const arrangeSec = section(null, 'Arrange');
  const orderRow = el(doc, 'div', 'sp-row');
  const orderButtons: Array<[Order, string, string]> = [
    ['front', 'Front', 'Bring to front'],
    ['forward', 'Forward', 'Bring forward'],
    ['backward', 'Backward', 'Send backward'],
    ['back', 'Back', 'Send to back'],
  ];
  for (const [to, text, label] of orderButtons) {
    const b = button(doc, text, label, 'sp-btn sp-action');
    b.addEventListener('click', () => reorderSelection(editor, [...editor.selection.ids], to));
    orderRow.append(b);
  }
  const flagRow = el(doc, 'div', 'sp-row');
  const lockBtn = button(doc, 'Lock', 'Lock');
  const hideBtn = button(doc, 'Hide', 'Hide');
  const dupBtn = button(doc, 'Duplicate', 'Duplicate', 'sp-btn sp-action');
  lockBtn.addEventListener('click', () => toggleFlag(editor, [...editor.selection.ids], 'locked'));
  hideBtn.addEventListener('click', () => toggleFlag(editor, [...editor.selection.ids], 'hidden'));
  dupBtn.addEventListener('click', () => duplicateSelection(editor, [...editor.selection.ids]));
  flagRow.append(lockBtn, hideBtn, dupBtn);
  arrangeSec.append(orderRow, flagRow);
  syncers.push((_sum, shapes) => {
    const locked = commonValue(shapes.map((s) => s.locked));
    const hidden = commonValue(shapes.map((s) => s.hidden));
    lockBtn.setAttribute('aria-pressed', locked.mixed ? 'mixed' : String(locked.value === true));
    hideBtn.setAttribute('aria-pressed', hidden.mixed ? 'mixed' : String(hidden.value === true));
  });

  host.append(root);

  // -- refresh and position ------------------------------------------------

  /** Update the DOM in place. Never rebuilds it. */
  function refresh(): void {
    const shapes = editor.selection.shapes;
    const hasSelection = shapes.length > 0;
    // The reopen chip only appears when there is something the panel could
    // act on; a stray button floating over an empty board is just clutter.
    root.hidden = collapsed || !hasSelection;
    reopen.hidden = !collapsed || !hasSelection;
    if (!hasSelection || collapsed) return;
    const types = [...new Set(shapes.map((s) => s.type))];
    const groups = controlGroupsFor(types);
    const sum = summarize(shapes, groups);
    for (const sec of sections) {
      sec.root.hidden = sec.group !== null && !groups.has(sec.group);
      sec.mixed.hidden = !(sec.group !== null && GROUP_KEYS[sec.group].some((k) => sum[k]?.mixed === true));
    }
    for (const sync of syncers) sync(sum, shapes);
  }

  function place(): void {
    const b = editor.selection.bounds;
    if (!b || root.hidden) return;
    const cam: Camera = editor.camera;
    const vw = editor.vw;
    const vh = editor.vh;
    const tl = worldToScreen(cam, vw, vh, { x: b.x, y: b.y });
    const br = worldToScreen(cam, vw, vh, { x: b.x + b.w, y: b.y + b.h });
    const left = Math.min(tl.x, br.x);
    const right = Math.max(tl.x, br.x);
    const top = Math.min(tl.y, br.y);
    const bottom = Math.max(tl.y, br.y);
    const pw = root.offsetWidth || PANEL_WIDTH;
    const ph = root.offsetHeight || 360;
    const gap = PANEL_GAP;

    let x: number;
    let y: number;
    if (vw - right >= pw + gap * 2) {
      // Right of the selection.
      x = right + gap;
      y = clamp(top, gap, Math.max(gap, vh - ph - gap));
    } else if (left >= pw + gap * 2) {
      // Left of the selection.
      x = left - gap - pw;
      y = clamp(top, gap, Math.max(gap, vh - ph - gap));
    } else {
      // No room at either side: below the selection, else above, else pinned top.
      x = clamp(left, gap, Math.max(gap, vw - pw - gap));
      const below = bottom + gap;
      const above = top - gap - ph;
      y = below + ph <= vh - gap ? below : above >= gap ? above : gap;
    }
    root.style.left = `${Math.round(x)}px`;
    root.style.top = `${Math.round(y)}px`;
  }

  // Coalesce bursts of store and selection events into one frame.
  let frame = 0;
  function schedule(): void {
    if (frame !== 0) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      refresh();
      place();
    });
  }

  // Keep canvas gestures from firing through the panel: a click here must not
  // deselect, and typing in the hex box must not switch tools.
  const stop = (e: Event): void => e.stopPropagation();
  root.addEventListener('pointerdown', stop);
  root.addEventListener('keydown', stop);
  root.addEventListener('wheel', stop);
  // The reopen chip lives in the canvas host too: without this, pressing it
  // reads as a click on empty canvas, clears the selection and hides the chip
  // before its click can fire.
  reopen.addEventListener('pointerdown', stop);

  const unsubscribers = [
    editor.selection.subscribe(schedule),
    editor.store.subscribe(schedule),
  ];
  win.addEventListener('resize', schedule);

  refresh();
  place();

  function setCollapsed(next: boolean): void {
    collapsed = next;
    writeCollapsed(next);
    refresh();
    schedule();
  }

  closeBtn.addEventListener('click', () => {
    setCollapsed(true);
    // Hand focus somewhere sensible rather than letting it fall to <body>,
    // which would strand a keyboard user with no obvious place to be.
    reopen.focus();
  });
  reopen.addEventListener('click', () => {
    setCollapsed(false);
    closeBtn.focus();
  });

  return {
    el: root,
    get collapsed() {
      return collapsed;
    },
    collapse: () => setCollapsed(true),
    expand: () => setCollapsed(false),
    dispose() {
      for (const u of unsubscribers) u();
      win.removeEventListener('resize', schedule);
      if (frame !== 0) win.cancelAnimationFrame(frame);
      root.removeEventListener('pointerdown', stop);
      root.removeEventListener('keydown', stop);
      root.removeEventListener('wheel', stop);
      reopen.removeEventListener('pointerdown', stop);
      reopen.remove();
      root.remove();
    },
  };
}
