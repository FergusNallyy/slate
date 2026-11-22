/**
 * Layers: a z-ordered, nested, virtualised tree of the current page's shapes.
 *
 * Two layers, kept separate on purpose:
 *  - Pure logic (exported, unit-tested): building the flat row list from the
 *    shape record, the virtualiser's row window, the drag-drop plan and which
 *    store transactions can change the tree at all.
 *  - mountLayers(): builds the DOM once and updates it in place.
 *
 * VIRTUALISATION
 * --------------
 * The scroll container holds one spacer of `rows * LAYER_ROW_HEIGHT` px and a
 * fixed POOL of row elements, sized to the viewport plus LAYER_OVERSCAN rows
 * either side (about 30 nodes for a 600px panel, whatever the board size).
 * Row r always lives in pool[r % poolSize], so scrolling re-binds only the rows
 * that entered the window; the rest are untouched. Rows are absolutely
 * positioned with a transform, so a scroll tick is a handful of style writes.
 *
 * What it holds up to: the DOM is O(viewport), independent of N. The remaining
 * O(N) cost is rebuilding the flat row array, paid only on structural change
 * (add/remove/reparent/reorder/lock/hide/rename/text edit) and coalesced to one
 * per LAYER_REBUILD_MS; dragging, resizing and recolouring shapes never
 * rebuilds it. Designed for 20,000 shapes; the row array is the only thing that
 * grows, and browsers cap a scroll height at roughly 33M px, i.e. about 1.1M
 * rows at 28px.
 *
 * Keyboard (the list is one tab stop using aria-activedescendant, so a row
 * being recycled never loses focus): Up/Down/Home/End/PageUp/PageDown move,
 * Right/Left expand, collapse or step in/out, Enter or Space selects
 * (Ctrl/Shift extend), L locks, H hides, Alt+Up/Down reorders (Shift for
 * front/back), Delete is left to the board's own shortcut.
 */

import type { Shape, ShapeId, ShapeType, Transaction } from '@/core/types';
import type { Editor } from '@/editor';
import { byIndex, indexBetween } from '@/core/ids';
import type { ReorderTo, Store } from '@/core/store';
import './panels.css';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const LAYER_ROW_HEIGHT = 28;
export const LAYER_OVERSCAN = 6;
export const LAYER_REBUILD_MS = 32;
const FALLBACK_HEIGHT = 320;
const INDENT_PX = 14;
const DRAG_THRESHOLD = 4;
const AUTOSCROLL_EDGE = 28;
const AUTOSCROLL_STEP = 14;

// ---------------------------------------------------------------------------
// Row model
// ---------------------------------------------------------------------------

export interface LayerRow {
  id: ShapeId;
  type: ShapeType;
  /** Nesting depth; 0 is the page root. */
  depth: number;
  parent: ShapeId | null;
  /** The shape's own name or text, or null when it has none. */
  name: string | null;
  typeLabel: string;
  locked: boolean;
  hidden: boolean;
  /** Locked / hidden because an ancestor is, not the shape itself. */
  lockedByParent: boolean;
  hiddenByParent: boolean;
  hasChildren: boolean;
  expanded: boolean;
}

const TYPE_NAMES: Record<ShapeType, string> = {
  geo: 'Shape',
  draw: 'Drawing',
  text: 'Text',
  note: 'Note',
  image: 'Image',
  line: 'Line',
  arrow: 'Arrow',
  frame: 'Frame',
  group: 'Group',
};

const GEO_NAMES: Record<string, string> = {
  rect: 'Rectangle',
  roundRect: 'Rounded rectangle',
  ellipse: 'Ellipse',
  triangle: 'Triangle',
  diamond: 'Diamond',
  pentagon: 'Pentagon',
  hexagon: 'Hexagon',
  star: 'Star',
  cloud: 'Cloud',
  cylinder: 'Cylinder',
  blockArrow: 'Block arrow',
  speechBubble: 'Speech bubble',
};

const GLYPHS: Record<ShapeType, string> = {
  geo: '▭',
  draw: '✎',
  text: 'T',
  note: '▤',
  image: '▣',
  line: '╱',
  arrow: '→',
  frame: '#',
  group: '❐',
};

export function typeLabelOf(shape: Shape): string {
  if (shape.type === 'geo') return GEO_NAMES[shape.geo] ?? TYPE_NAMES.geo;
  return TYPE_NAMES[shape.type];
}

function oneLine(text: string, max = 60): string | null {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t === '') return null;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** The shape's own name or text, or null when it has none. */
export function layerLabel(shape: Shape): string | null {
  switch (shape.type) {
    case 'frame':
      return oneLine(shape.name);
    case 'geo':
    case 'arrow':
      return oneLine(shape.label.text);
    case 'text':
    case 'note':
      return oneLine(shape.props.text);
    default:
      return null;
  }
}

/**
 * Flatten a page's shapes into display rows, FRONT FIRST (topmost layer at the
 * top of the list, like every design tool). Children nest under their frame or
 * group, also front first. A shape whose parent is missing is treated as a root
 * shape, and a parent cycle is unreachable and simply not listed, so corrupt
 * data cannot hang the panel. Collapsed parents list no descendants.
 *
 * One pass to bucket children, one sort per bucket, one iterative walk.
 */
export function buildLayerRows(
  shapes: Readonly<Record<ShapeId, Shape>> | readonly Shape[],
  collapsed: ReadonlySet<ShapeId> = new Set(),
): LayerRow[] {
  const all: readonly Shape[] = Array.isArray(shapes) ? (shapes as readonly Shape[]) : Object.values(shapes);
  const ids = new Set<ShapeId>();
  for (const s of all) ids.add(s.id);

  const kids = new Map<ShapeId | null, Shape[]>();
  for (const s of all) {
    const key = s.parent !== null && ids.has(s.parent) ? s.parent : null;
    const list = kids.get(key);
    if (list) list.push(s);
    else kids.set(key, [s]);
  }
  for (const list of kids.values()) list.sort(byIndex).reverse();

  const rows: LayerRow[] = [];
  interface Frame {
    shape: Shape;
    depth: number;
    lockedByParent: boolean;
    hiddenByParent: boolean;
  }
  const stack: Frame[] = [];
  const roots = kids.get(null) ?? [];
  for (let i = roots.length - 1; i >= 0; i -= 1) {
    stack.push({ shape: roots[i] as Shape, depth: 0, lockedByParent: false, hiddenByParent: false });
  }
  while (stack.length > 0) {
    const f = stack.pop() as Frame;
    const s = f.shape;
    const children = kids.get(s.id);
    const hasChildren = children !== undefined && children.length > 0;
    const expanded = hasChildren && !collapsed.has(s.id);
    rows.push({
      id: s.id,
      type: s.type,
      depth: f.depth,
      parent: s.parent !== null && ids.has(s.parent) ? s.parent : null,
      name: layerLabel(s),
      typeLabel: typeLabelOf(s),
      locked: s.locked,
      hidden: s.hidden,
      lockedByParent: f.lockedByParent,
      hiddenByParent: f.hiddenByParent,
      hasChildren,
      expanded,
    });
    if (expanded && children) {
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push({
          shape: children[i] as Shape,
          depth: f.depth + 1,
          lockedByParent: f.lockedByParent || s.locked,
          hiddenByParent: f.hiddenByParent || s.hidden,
        });
      }
    }
  }
  return rows;
}

const STRUCTURAL_KEYS: ReadonlySet<string> = new Set(['parent', 'index', 'locked', 'hidden', 'name', 'label', 'props']);

/**
 * Can this transaction change the layer tree? Moving, resizing and restyling
 * shapes cannot, and those are the transactions that arrive at 60Hz during a
 * drag, so ignoring them is what keeps a 20k-shape board cheap. A transaction
 * with no patches (page switch, document load) always counts.
 */
export function isLayerRelevant(tx: Pick<Transaction, 'patches'>): boolean {
  if (tx.patches.length === 0) return true;
  for (const p of tx.patches) {
    if (p.op === 'add' || p.op === 'remove' || p.op === 'page') return true;
    if (p.op === 'update') {
      for (const k in p.after) if (STRUCTURAL_KEYS.has(k)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Virtualiser
// ---------------------------------------------------------------------------

export interface RowWindow {
  /** First row index to render. */
  start: number;
  /** One past the last row index to render. */
  end: number;
  /** Total scrollable height in px. */
  total: number;
}

/** Which rows to render for a scroll offset: the visible ones plus `overscan` either side. */
export function computeWindow(
  scrollTop: number,
  viewportH: number,
  rowH: number,
  count: number,
  overscan = LAYER_OVERSCAN,
): RowWindow {
  const total = count * rowH;
  if (count <= 0 || rowH <= 0) return { start: 0, end: 0, total: Math.max(total, 0) };
  const top = Math.min(Math.max(scrollTop, 0), Math.max(total - viewportH, 0));
  const first = Math.floor(top / rowH);
  const last = Math.ceil((top + Math.max(viewportH, 0)) / rowH);
  return {
    start: Math.max(0, first - overscan),
    end: Math.min(count, Math.max(last, first + 1) + overscan),
    total,
  };
}

/** Pool size needed to cover any window for this viewport height. */
export function poolSizeFor(viewportH: number, rowH: number, overscan = LAYER_OVERSCAN): number {
  return Math.ceil(Math.max(viewportH, 0) / rowH) + 1 + overscan * 2;
}

// ---------------------------------------------------------------------------
// Drag and drop planning
// ---------------------------------------------------------------------------

export type DropZone = 'above' | 'inside' | 'below';

/** The slice of Store the planner reads. */
export interface LayerTree {
  get(id: ShapeId): Shape | undefined;
  /** Direct children, ascending z-order (null = page root). */
  childrenOf(parent: ShapeId | null): Shape[];
}

export interface DropPlan {
  id: ShapeId;
  parent: ShapeId | null;
  reparent: boolean;
  /** Mutator.reorder verb when one fits; otherwise 'index'. */
  op: ReorderTo | 'index';
  /** Neighbouring fractional indices for 'index'. */
  lo: string | null;
  hi: string | null;
}

export function canContain(shape: Shape): boolean {
  return shape.type === 'frame' || shape.type === 'group';
}

/**
 * Which zone of a row a pointer is over. Rows that can hold children have a
 * middle band for "drop inside"; others split in half.
 */
export function dropZoneAt(offsetY: number, rowH: number, container: boolean): DropZone {
  const f = rowH > 0 ? offsetY / rowH : 0.5;
  if (container) return f < 0.25 ? 'above' : f > 0.75 ? 'below' : 'inside';
  return f < 0.5 ? 'above' : 'below';
}

/**
 * Work out what dropping `dragId` on `targetId` in `zone` means. "above" is
 * visually above, i.e. HIGHER z-order. Returns null for no-ops and for illegal
 * drops (onto itself or into its own descendant).
 *
 * The result prefers the Mutator.reorder verbs (front/back/forward/backward);
 * only a jump of more than one place that touches neither end falls back to
 * writing a fractional index directly, which is exactly what reorder() does
 * internally, without paying N sorted passes to take N single steps.
 */
export function planDrop(tree: LayerTree, dragId: ShapeId, targetId: ShapeId, zone: DropZone): DropPlan | null {
  if (dragId === targetId) return null;
  const drag = tree.get(dragId);
  const target = tree.get(targetId);
  if (!drag || !target) return null;
  // Illegal if the target is the dragged shape's descendant.
  for (let cur: Shape | undefined = target, guard = 0; cur && guard < 10000; cur = cur.parent === null ? undefined : tree.get(cur.parent), guard += 1) {
    if (cur.id === dragId) return null;
  }
  let parent: ShapeId | null;
  if (zone === 'inside') {
    if (!canContain(target)) return null;
    parent = target.id;
  } else {
    parent = target.parent;
  }
  const original = tree.childrenOf(parent);
  const sibs = original.filter((s) => s.id !== dragId);
  let pos: number;
  if (zone === 'inside') pos = sibs.length;
  else {
    const ti = sibs.findIndex((s) => s.id === targetId);
    if (ti < 0) return null;
    pos = zone === 'above' ? ti + 1 : ti;
  }
  const reparent = parent !== drag.parent;
  const lo = sibs[pos - 1]?.index ?? null;
  const hi = sibs[pos]?.index ?? null;
  if (!reparent) {
    const orig = original.findIndex((s) => s.id === dragId);
    if (pos === orig) return null;
    let op: DropPlan['op'] = 'index';
    if (pos === sibs.length) op = 'front';
    else if (pos === 0) op = 'back';
    else if (pos === orig + 1) op = 'forward';
    else if (pos === orig - 1) op = 'backward';
    return { id: dragId, parent, reparent: false, op, lo, hi };
  }
  const op: DropPlan['op'] = pos === sibs.length ? 'front' : pos === 0 ? 'back' : 'index';
  return { id: dragId, parent, reparent: true, op, lo, hi };
}

/** Apply a plan as one undo entry. */
export function applyDrop(store: Store, plan: DropPlan): void {
  store.transact('Reorder layers', (tx) => {
    if (plan.reparent) tx.reparent(plan.id, plan.parent);
    if (plan.op === 'index') tx.update(plan.id, { index: indexBetween(plan.lo, plan.hi) } as Partial<Shape>);
    else tx.reorder(plan.id, plan.op);
  });
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

export interface LayersOptions {
  placement?: 'absolute' | 'static';
  className?: string;
}

export interface LayersHandle {
  readonly el: HTMLElement;
  /** Rows currently in the tree (visible, after collapsing). */
  readonly rowCount: number;
  /** Row elements currently in the DOM: the virtualiser's pool. */
  readonly domRowCount: number;
  /** Rebuild and repaint now instead of waiting for the coalescing timer. */
  flush(): void;
  destroy(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgIcon(doc: Document, ds: string[]): SVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of ds) {
    const p = doc.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '1.5');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    svg.append(p);
  }
  return svg;
}

const LOCK_ICON = ['M4.5 7.5h7v5.5h-7z', 'M6 7.5V5.5a2 2 0 0 1 4 0v2'];
const EYE_ICON = ['M1.5 8s2.3-4 6.5-4 6.5 4 6.5 4-2.3 4-6.5 4-6.5-4-6.5-4z', 'M8 6.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4z'];

interface Slot {
  el: HTMLElement;
  caret: HTMLElement;
  glyph: HTMLElement;
  name: HTMLElement;
  lock: HTMLButtonElement;
  hide: HTMLButtonElement;
  idx: number;
  row: LayerRow | null;
  flags: string;
}

export function mountLayers(host: HTMLElement, editor: Editor, opts: LayersOptions = {}): LayersHandle {
  const doc = host.ownerDocument;
  const win: Window = doc.defaultView ?? window;
  const G = win as Window & typeof globalThis;
  const store = editor.store;
  const uid = Math.random().toString(36).slice(2, 8);

  const root = doc.createElement('section');
  root.className =
    'layers' + (opts.placement === 'static' ? ' is-static' : '') + (opts.className ? ' ' + opts.className : '');
  root.setAttribute('aria-label', 'Layers');

  const head = doc.createElement('header');
  head.className = 'ly-head';
  const title = doc.createElement('h3');
  title.className = 'ly-title';
  title.textContent = 'Layers';
  const count = doc.createElement('span');
  count.className = 'ly-count';
  head.append(title, count);

  const help = doc.createElement('p');
  help.className = 'ly-sr';
  help.id = `ly-help-${uid}`;
  help.textContent =
    'Arrow keys move. Enter selects. L locks, H hides. Alt plus Up or Down reorders. Right and Left expand and collapse.';

  const list = doc.createElement('div');
  list.className = 'ly-list';
  list.tabIndex = 0;
  list.setAttribute('role', 'tree');
  list.setAttribute('aria-label', 'Layers');
  list.setAttribute('aria-multiselectable', 'true');
  list.setAttribute('aria-describedby', help.id);
  const spacer = doc.createElement('div');
  spacer.className = 'ly-spacer';
  const dropMark = doc.createElement('div');
  dropMark.className = 'ly-drop';
  dropMark.hidden = true;
  const empty = doc.createElement('p');
  empty.className = 'ly-empty';
  empty.textContent = 'Nothing on this page yet.';
  spacer.append(dropMark);
  list.append(spacer);
  root.append(head, help, list, empty);
  host.append(root);

  // -- state -------------------------------------------------------------

  let rows: LayerRow[] = [];
  let rowIndex = new Map<ShapeId, number>();
  const collapsed = new Set<ShapeId>();
  let selected: ReadonlySet<ShapeId> = new Set(editor.selection.ids);
  let activeId: ShapeId | null = null;
  let anchorId: ShapeId | null = null;
  let draggingId: ShapeId | null = null;
  let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  let frame: number | null = null;
  let frameIsTimeout = false;
  let dead = false;
  const pool: Slot[] = [];
  const slotOf = new WeakMap<Element, Slot>();

  const viewH = (): number => list.clientHeight || FALLBACK_HEIGHT;

  // -- pool --------------------------------------------------------------

  function makeSlot(): Slot {
    const el = doc.createElement('div');
    el.className = 'ly-row';
    el.setAttribute('role', 'treeitem');
    el.id = `ly-row-${uid}-${pool.length}`;
    const caret = doc.createElement('span');
    caret.className = 'ly-caret';
    caret.setAttribute('aria-hidden', 'true');
    const glyph = doc.createElement('span');
    glyph.className = 'ly-glyph';
    glyph.setAttribute('aria-hidden', 'true');
    const name = doc.createElement('span');
    name.className = 'ly-name';
    const lock = doc.createElement('button');
    lock.type = 'button';
    lock.className = 'ly-btn ly-lock';
    lock.tabIndex = -1;
    lock.append(svgIcon(doc, LOCK_ICON));
    const hide = doc.createElement('button');
    hide.type = 'button';
    hide.className = 'ly-btn ly-hide';
    hide.tabIndex = -1;
    hide.append(svgIcon(doc, EYE_ICON));
    el.append(caret, glyph, name, lock, hide);
    spacer.append(el);
    const slot: Slot = { el, caret, glyph, name, lock, hide, idx: -1, row: null, flags: '' };
    slotOf.set(el, slot);
    return slot;
  }

  function bind(slot: Slot, row: LayerRow, idx: number): void {
    const isSel = selected.has(row.id);
    const isActive = row.id === activeId;
    const isDrag = row.id === draggingId;
    const flags = `${isSel ? 1 : 0}${isActive ? 1 : 0}${isDrag ? 1 : 0}`;
    if (slot.row === row && slot.idx === idx && slot.flags === flags) return;
    const rebind = slot.row !== row;
    slot.row = row;
    slot.idx = idx;
    slot.flags = flags;
    const el = slot.el;
    el.hidden = false;
    el.style.transform = `translateY(${idx * LAYER_ROW_HEIGHT}px)`;
    el.classList.toggle('is-selected', isSel);
    el.classList.toggle('is-active', isActive);
    el.classList.toggle('is-dragging', isDrag);
    el.setAttribute('aria-selected', isSel ? 'true' : 'false');
    if (!rebind) return;
    el.style.paddingInlineStart = 6 + row.depth * INDENT_PX + 'px';
    el.setAttribute('aria-level', String(row.depth + 1));
    if (row.hasChildren) el.setAttribute('aria-expanded', row.expanded ? 'true' : 'false');
    else el.removeAttribute('aria-expanded');
    el.classList.toggle('is-hidden', row.hidden || row.hiddenByParent);
    el.classList.toggle('is-locked', row.locked || row.lockedByParent);
    el.classList.toggle('is-container', row.hasChildren);
    el.dataset.id = row.id;
    slot.caret.textContent = row.hasChildren ? (row.expanded ? '▾' : '▸') : '';
    slot.glyph.textContent = GLYPHS[row.type];
    const label = row.name ?? row.typeLabel;
    slot.name.textContent = label;
    slot.name.classList.toggle('is-unnamed', row.name === null);
    const state = (row.locked ? ', locked' : '') + (row.hidden ? ', hidden' : '');
    el.setAttribute('aria-label', `${label}, ${row.typeLabel}${state}`);
    slot.lock.setAttribute('aria-label', `${row.locked ? 'Unlock' : 'Lock'} ${label}`);
    slot.lock.setAttribute('aria-pressed', row.locked ? 'true' : 'false');
    slot.lock.title = row.locked ? 'Unlock' : 'Lock';
    slot.lock.classList.toggle('is-on', row.locked);
    slot.hide.setAttribute('aria-label', `${row.hidden ? 'Show' : 'Hide'} ${label}`);
    slot.hide.setAttribute('aria-pressed', row.hidden ? 'true' : 'false');
    slot.hide.title = row.hidden ? 'Show' : 'Hide';
    slot.hide.classList.toggle('is-on', row.hidden);
  }

  // -- render (window only) ----------------------------------------------

  function render(): void {
    frame = null;
    if (dead) return;
    const h = viewH();
    const win_ = computeWindow(list.scrollTop, h, LAYER_ROW_HEIGHT, rows.length);
    spacer.style.height = win_.total + 'px';
    const need = poolSizeFor(h, LAYER_ROW_HEIGHT);
    if (pool.length < need) {
      // Growing the pool changes the r % poolSize mapping: rebind everything.
      while (pool.length < need) pool.push(makeSlot());
      for (const s of pool) s.row = null;
    }
    const n = pool.length;
    const used = new Set<Slot>();
    for (let r = win_.start; r < win_.end; r += 1) {
      const slot = pool[r % n] as Slot;
      used.add(slot);
      bind(slot, rows[r] as LayerRow, r);
    }
    for (const s of pool) {
      if (used.has(s)) continue;
      if (!s.el.hidden) s.el.hidden = true;
      s.row = null;
    }
    const ai = activeId === null ? undefined : rowIndex.get(activeId);
    const activeSlot = ai === undefined || ai < win_.start || ai >= win_.end ? undefined : pool[ai % n];
    if (activeSlot) list.setAttribute('aria-activedescendant', activeSlot.el.id);
    else list.removeAttribute('aria-activedescendant');
    const text = rows.length === 1 ? '1 layer' : `${rows.length} layers`;
    if (count.textContent !== text) count.textContent = text;
    empty.hidden = rows.length > 0;
  }

  function scheduleRender(): void {
    if (dead || frame !== null) return;
    if (typeof win.requestAnimationFrame === 'function') {
      frameIsTimeout = false;
      frame = win.requestAnimationFrame(render);
    } else {
      frameIsTimeout = true;
      frame = setTimeout(render, 16) as unknown as number;
    }
  }

  function rebuild(): void {
    rebuildTimer = null;
    if (dead) return;
    rows = buildLayerRows(store.page.shapes, collapsed);
    rowIndex = new Map();
    for (let i = 0; i < rows.length; i += 1) rowIndex.set((rows[i] as LayerRow).id, i);
    if (activeId !== null && !rowIndex.has(activeId)) activeId = null;
    if (anchorId !== null && !rowIndex.has(anchorId)) anchorId = null;
    for (const id of Array.from(collapsed)) if (!store.get(id)) collapsed.delete(id);
    for (const s of pool) s.row = null;
    render();
  }

  function scheduleRebuild(): void {
    if (dead || rebuildTimer !== null) return;
    rebuildTimer = setTimeout(rebuild, LAYER_REBUILD_MS);
  }

  function ensureVisible(idx: number): void {
    const h = viewH();
    const top = idx * LAYER_ROW_HEIGHT;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + LAYER_ROW_HEIGHT > list.scrollTop + h) list.scrollTop = top + LAYER_ROW_HEIGHT - h;
    render();
  }

  function setActive(id: ShapeId | null, scroll = true): void {
    activeId = id;
    const idx = id === null ? undefined : rowIndex.get(id);
    if (idx !== undefined && scroll) ensureVisible(idx);
    else render();
  }

  // -- subscriptions -----------------------------------------------------

  const unsubStore = store.subscribe((tx) => {
    if (dead) return;
    if (isLayerRelevant(tx)) scheduleRebuild();
  });

  const unsubSel = editor.selection.subscribe(() => {
    if (dead) return;
    selected = new Set(editor.selection.ids);
    const last = editor.selection.ids[editor.selection.ids.length - 1];
    if (last !== undefined) {
      // Reveal a shape selected on the canvas: open any collapsed ancestors.
      let opened = false;
      for (let p = store.get(last)?.parent ?? null, guard = 0; p !== null && guard < 10000; p = store.get(p)?.parent ?? null, guard += 1) {
        if (collapsed.delete(p)) opened = true;
      }
      if (opened) {
        if (rebuildTimer !== null) clearTimeout(rebuildTimer);
        rebuild();
      }
      activeId = last;
      const idx = rowIndex.get(last);
      if (idx !== undefined) ensureVisible(idx);
      else render();
    } else {
      render();
    }
  });

  let resizeObs: ResizeObserver | null = null;
  if (typeof G.ResizeObserver === 'function') {
    resizeObs = new G.ResizeObserver(() => scheduleRender());
    resizeObs.observe(list);
  }

  const onScroll = (): void => scheduleRender();
  list.addEventListener('scroll', onScroll, { passive: true });

  // -- actions -----------------------------------------------------------

  function toggleFlag(id: ShapeId, key: 'locked' | 'hidden'): void {
    const s = store.get(id);
    if (!s) return;
    const label = key === 'locked' ? (s.locked ? 'Unlock layer' : 'Lock layer') : s.hidden ? 'Show layer' : 'Hide layer';
    store.transact(label, (tx) => tx.update(id, { [key]: !s[key] } as Partial<Shape>));
  }

  function toggleCollapse(id: ShapeId): void {
    if (collapsed.has(id)) collapsed.delete(id);
    else collapsed.add(id);
    if (rebuildTimer !== null) clearTimeout(rebuildTimer);
    rebuild();
  }

  function select(id: ShapeId, e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): void {
    const idx = rowIndex.get(id);
    if (e.shiftKey && anchorId !== null && idx !== undefined) {
      const a = rowIndex.get(anchorId);
      if (a !== undefined) {
        const lo = Math.min(a, idx);
        const hi = Math.max(a, idx);
        const ids: ShapeId[] = [];
        for (let i = lo; i <= hi; i += 1) ids.push((rows[i] as LayerRow).id);
        editor.selection.set(ids);
        activeId = id;
        render();
        return;
      }
    }
    if (e.ctrlKey || e.metaKey || e.shiftKey) editor.selection.toggle(id);
    else editor.selection.set([id]);
    anchorId = id;
    activeId = id;
    render();
  }

  // -- pointer -----------------------------------------------------------

  let press: { id: ShapeId; pointer: number; x: number; y: number; moved: boolean } | null = null;
  let lastPointerY = 0;
  let plan: DropPlan | null = null;
  let planKey = '';
  let autoTimer: ReturnType<typeof setInterval> | null = null;

  const rowEl = (t: EventTarget | null): HTMLElement | null =>
    t instanceof Element ? (t.closest('.ly-row') as HTMLElement | null) : null;

  function stopAuto(): void {
    if (autoTimer !== null) clearInterval(autoTimer);
    autoTimer = null;
  }

  function updateDrop(): void {
    if (!press || !press.moved) return;
    const r = list.getBoundingClientRect();
    const y = lastPointerY - r.top + list.scrollTop;
    const idx = Math.min(Math.max(Math.floor(y / LAYER_ROW_HEIGHT), 0), rows.length - 1);
    const target = rows[idx];
    if (!target) return;
    const targetShape = store.get(target.id);
    const zone = dropZoneAt(y - idx * LAYER_ROW_HEIGHT, LAYER_ROW_HEIGHT, targetShape ? canContain(targetShape) : false);
    const key = `${target.id}|${zone}`;
    if (key !== planKey) {
      planKey = key;
      plan = planDrop(store, press.id, target.id, zone);
    }
    if (!plan) {
      dropMark.hidden = true;
      return;
    }
    dropMark.hidden = false;
    dropMark.dataset.zone = zone;
    const top = zone === 'below' ? (idx + 1) * LAYER_ROW_HEIGHT : idx * LAYER_ROW_HEIGHT;
    dropMark.style.transform = `translateY(${top}px)`;
    dropMark.style.marginInlineStart = (zone === 'inside' ? target.depth + 1 : target.depth) * INDENT_PX + 'px';
    dropMark.classList.toggle('is-inside', zone === 'inside');
  }

  const onPointerDown = (e: PointerEvent): void => {
    e.stopPropagation();
    if (e.button !== 0) return;
    const el = rowEl(e.target);
    const slot = el ? slotOf.get(el) : undefined;
    if (!el || !slot?.row) return;
    if ((e.target as Element).closest('.ly-btn, .ly-caret')) return;
    press = { id: slot.row.id, pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    lastPointerY = e.clientY;
  };

  const onPointerMove = (e: PointerEvent): void => {
    e.stopPropagation();
    if (!press || e.pointerId !== press.pointer) return;
    lastPointerY = e.clientY;
    if (!press.moved) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
      press.moved = true;
      draggingId = press.id;
      planKey = '';
      try {
        list.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic pointer ids */
      }
      list.classList.add('is-reordering');
      render();
    }
    const r = list.getBoundingClientRect();
    stopAuto();
    if (e.clientY < r.top + AUTOSCROLL_EDGE || e.clientY > r.bottom - AUTOSCROLL_EDGE) {
      const dir = e.clientY < r.top + AUTOSCROLL_EDGE ? -1 : 1;
      autoTimer = setInterval(() => {
        list.scrollTop += dir * AUTOSCROLL_STEP;
        updateDrop();
      }, 16);
    }
    updateDrop();
  };

  function endPress(e: PointerEvent, commit: boolean): void {
    e.stopPropagation();
    if (!press || e.pointerId !== press.pointer) return;
    const p = press;
    const pending = plan;
    press = null;
    plan = null;
    planKey = '';
    stopAuto();
    try {
      list.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    list.classList.remove('is-reordering');
    dropMark.hidden = true;
    draggingId = null;
    if (!commit) {
      render();
      return;
    }
    if (p.moved) {
      if (pending) applyDrop(store, pending);
      else render();
    } else {
      select(p.id, e);
    }
  }
  const onPointerUp = (e: PointerEvent): void => endPress(e, true);
  const onPointerCancel = (e: PointerEvent): void => endPress(e, false);

  const onClick = (e: MouseEvent): void => {
    e.stopPropagation();
    const el = rowEl(e.target);
    const slot = el ? slotOf.get(el) : undefined;
    if (!el || !slot?.row) return;
    const t = e.target as Element;
    if (t.closest('.ly-lock')) toggleFlag(slot.row.id, 'locked');
    else if (t.closest('.ly-hide')) toggleFlag(slot.row.id, 'hidden');
    else if (t.closest('.ly-caret') && slot.row.hasChildren) toggleCollapse(slot.row.id);
    // Plain row clicks are handled on pointer-up so a drag never also selects.
  };

  const onDblClick = (e: MouseEvent): void => {
    e.stopPropagation();
    const el = rowEl(e.target);
    const slot = el ? slotOf.get(el) : undefined;
    if (!slot?.row || (e.target as Element).closest('.ly-btn')) return;
    editor.zoomToShapes([slot.row.id]);
  };

  // -- keyboard ----------------------------------------------------------

  const onKey = (e: KeyboardEvent): void => {
    if (rows.length === 0) return;
    const cur = activeId === null ? -1 : (rowIndex.get(activeId) ?? -1);
    const move = (to: number): void => {
      const i = Math.min(Math.max(to, 0), rows.length - 1);
      setActive((rows[i] as LayerRow).id);
    };
    const row = cur >= 0 ? (rows[cur] as LayerRow) : null;
    const page = Math.max(1, Math.floor(viewH() / LAYER_ROW_HEIGHT) - 1);
    let handled = true;

    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && row) {
      const up = e.key === 'ArrowUp';
      const to: ReorderTo = e.shiftKey ? (up ? 'front' : 'back') : up ? 'forward' : 'backward';
      store.transact('Reorder layers', (tx) => tx.reorder(row.id, to));
    } else if (e.ctrlKey || e.metaKey || e.altKey) {
      handled = false;
    } else if (e.key === 'ArrowDown') move(cur + 1);
    else if (e.key === 'ArrowUp') move(cur < 0 ? 0 : cur - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(rows.length - 1);
    else if (e.key === 'PageDown') move(cur + page);
    else if (e.key === 'PageUp') move(cur - page);
    else if (e.key === 'ArrowRight' && row) {
      if (row.hasChildren && !row.expanded) toggleCollapse(row.id);
      else if (row.hasChildren) move(cur + 1);
    } else if (e.key === 'ArrowLeft' && row) {
      if (row.hasChildren && row.expanded) toggleCollapse(row.id);
      else if (row.parent !== null) {
        const pi = rowIndex.get(row.parent);
        if (pi !== undefined) move(pi);
      }
    } else if ((e.key === 'Enter' || e.key === ' ') && row) select(row.id, e);
    else if ((e.key === 'l' || e.key === 'L') && row) toggleFlag(row.id, 'locked');
    else if ((e.key === 'h' || e.key === 'H') && row) toggleFlag(row.id, 'hidden');
    else handled = false;

    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const stop = (e: Event): void => e.stopPropagation();

  list.addEventListener('pointerdown', onPointerDown);
  list.addEventListener('pointermove', onPointerMove);
  list.addEventListener('pointerup', onPointerUp);
  list.addEventListener('pointercancel', onPointerCancel);
  list.addEventListener('click', onClick);
  list.addEventListener('dblclick', onDblClick);
  list.addEventListener('keydown', onKey);
  root.addEventListener('pointerdown', stop);
  root.addEventListener('wheel', stop);
  root.addEventListener('contextmenu', stop);

  rebuild();
  const first = editor.selection.ids[editor.selection.ids.length - 1];
  if (first !== undefined) setActive(first);

  return {
    el: root,
    get rowCount() {
      return rows.length;
    },
    get domRowCount() {
      return spacer.querySelectorAll('.ly-row').length;
    },
    flush() {
      if (dead) return;
      if (rebuildTimer !== null) clearTimeout(rebuildTimer);
      rebuild();
    },
    destroy() {
      if (dead) return;
      dead = true;
      unsubStore();
      unsubSel();
      resizeObs?.disconnect();
      stopAuto();
      if (rebuildTimer !== null) clearTimeout(rebuildTimer);
      if (frame !== null) {
        if (frameIsTimeout) clearTimeout(frame);
        else win.cancelAnimationFrame(frame);
      }
      list.removeEventListener('scroll', onScroll);
      list.removeEventListener('pointerdown', onPointerDown);
      list.removeEventListener('pointermove', onPointerMove);
      list.removeEventListener('pointerup', onPointerUp);
      list.removeEventListener('pointercancel', onPointerCancel);
      list.removeEventListener('click', onClick);
      list.removeEventListener('dblclick', onDblClick);
      list.removeEventListener('keydown', onKey);
      root.removeEventListener('pointerdown', stop);
      root.removeEventListener('wheel', stop);
      root.removeEventListener('contextmenu', stop);
      root.remove();
    },
  };
}
