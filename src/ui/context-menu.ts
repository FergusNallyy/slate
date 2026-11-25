/**
 * Menus: the shared menu primitive, the pure placement maths, the default
 * edit actions, and the canvas context menu.
 *
 * Nothing here runs on import. A host calls `mountContextMenu(editor)`; the
 * top bar and tool rail call `createMenu` for their own dropdowns.
 *
 * Layers, kept separate:
 *  - `placeMenu` / `formatShortcut` — pure, unit-tested.
 *  - `createMenu` — the one menu implementation (roles, roving focus, arrow /
 *    Home / End / type-ahead, submenus, outside-click / scroll / Escape
 *    dismissal, focus return). DOM is built once; `refresh()` updates item
 *    state in place when the menu opens.
 *  - `createEditActions` — cut/copy/paste/group/etc. with an in-memory
 *    clipboard. A host can override any of them.
 *  - `mountContextMenu` — two menus (selection, empty canvas), built once.
 */

import type { BackgroundStyle, GeoKind, Rect, Shape, ShapeId, Vec } from '@/core/types';
import type { Editor } from '@/editor';
import type { Mutator } from '@/core/store';
import { worldToScreen } from '@/core/camera';
import { TIDY_MENU, runTidy, type TidyMenuItem } from '@/layout/live-tidy';
import { deleteShapes, translatePatch } from '@/tools/select';
import { exportJson, exportPng, exportSvg, sanitiseFileName, type ExportScope } from '@/io/export';
import { getCommandHost } from './commands';
import './chrome.css';

// ---------------------------------------------------------------------------
// Icons (shared by toolbar and topbar)
// ---------------------------------------------------------------------------

/** Build a 24x24 stroke icon from path data. Constant input only. */
export function svgIcon(paths: string, cls = 'sl-icon'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of paths.split(' M').map((p, i) => (i === 0 ? p : 'M' + p))) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

export const CHROME_ICONS = {
  undo: 'M9 14L4 9l5-5 M4 9h10a6 6 0 010 12h-3',
  redo: 'M15 14l5-5-5-5 M20 9H10a6 6 0 000 12h3',
  back: 'M15 5l-7 7 7 7',
  /** A location pin: "where's my stuff". */
  findWork: 'M12 21s-6-5.4-6-11a6 6 0 0112 0c0 5.6-6 11-6 11z M12 7.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5z',
  forward: 'M9 5l7 7-7 7',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  sun: 'M12 8a4 4 0 100 8 4 4 0 000-8z M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5L19 19 M5 19l1.5-1.5 M17.5 6.5L19 5',
  moon: 'M20 14A8 8 0 1110 4a6.5 6.5 0 0010 10z',
  check: 'M5 12l5 5 9-10',
} as const;

// ---------------------------------------------------------------------------
// Pure: placement
// ---------------------------------------------------------------------------

export interface PlaceInput {
  /** Where the menu attaches. A point is a rect with w = h = 0. */
  anchor: Rect;
  /** Natural (unconstrained) size of the menu. */
  size: { w: number; h: number };
  viewport: { w: number; h: number };
  /** Minimum distance kept from every viewport edge. Default 8. */
  margin?: number;
  /** Gap between anchor and menu along the main axis. Default 0. */
  gap?: number;
  /**
   * 'y': open below the anchor, aligned to its start edge (dropdowns, context
   * menus). 'x': open beside it (submenus, flyouts).
   */
  axis?: 'x' | 'y';
}

export interface Placement {
  x: number;
  y: number;
  /** Set when the menu is taller/wider than the room; the menu scrolls. */
  maxHeight: number | null;
  flippedX: boolean;
  flippedY: boolean;
}

/**
 * Position a menu so it stays fully inside the viewport. It prefers
 * below/right of the anchor, flips above/left when that does not fit, and when
 * neither side fits it takes the larger side and caps its height.
 */
export function placeMenu(input: PlaceInput): Placement {
  const { anchor, size, viewport } = input;
  const margin = input.margin ?? 8;
  const gap = input.gap ?? 0;
  const axis = input.axis ?? 'y';
  const maxW = Math.max(0, viewport.w - 2 * margin);
  const w = Math.min(size.w, maxW);

  let x: number;
  let y: number;
  let flippedX = false;
  let flippedY = false;
  let maxHeight: number | null = null;
  let h = size.h;

  if (axis === 'y') {
    // Horizontal: align left edges; flip to align right edges (a point anchor
    // has zero width, so this puts the menu to the cursor's left).
    x = anchor.x;
    if (x + w > viewport.w - margin) {
      x = anchor.x + anchor.w - w;
      flippedX = true;
    }
    const below = viewport.h - margin - (anchor.y + anchor.h + gap);
    const above = anchor.y - gap - margin;
    if (h <= below) {
      y = anchor.y + anchor.h + gap;
    } else if (h <= above) {
      y = anchor.y - gap - h;
      flippedY = true;
    } else if (below >= above) {
      y = anchor.y + anchor.h + gap;
      h = Math.max(0, below);
      maxHeight = h;
    } else {
      h = Math.max(0, above);
      y = anchor.y - gap - h;
      flippedY = true;
      maxHeight = h;
    }
  } else {
    // Beside the anchor; vertical start-aligned, flip to end-aligned.
    const right = viewport.w - margin - (anchor.x + anchor.w + gap);
    const left = anchor.x - gap - margin;
    if (w <= right) {
      x = anchor.x + anchor.w + gap;
    } else if (w <= left || left > right) {
      x = anchor.x - gap - w;
      flippedX = true;
    } else {
      x = anchor.x + anchor.w + gap;
    }
    y = anchor.y;
    const room = viewport.h - 2 * margin;
    if (h > room) {
      h = room;
      maxHeight = room;
    }
    if (y + h > viewport.h - margin) {
      y = anchor.y + anchor.h - h;
      flippedY = true;
    }
  }

  x = Math.min(Math.max(x, margin), Math.max(margin, viewport.w - margin - w));
  y = Math.min(Math.max(y, margin), Math.max(margin, viewport.h - margin - h));
  return { x, y, maxHeight, flippedX, flippedY };
}

// ---------------------------------------------------------------------------
// Menu primitive
// ---------------------------------------------------------------------------

export interface ItemState {
  disabled?: boolean;
  /** Shown as the tooltip while disabled: say what is missing. */
  reason?: string;
  checked?: boolean;
  label?: string;
  hidden?: boolean;
}

export interface MenuItem {
  kind: 'item';
  id: string;
  label: string;
  shortcut?: string;
  /** Path data for `svgIcon`. */
  icon?: string;
  /** Default 'menuitem'. Radio/checkbox items expose `aria-checked`. */
  role?: 'menuitem' | 'menuitemradio' | 'menuitemcheckbox';
  danger?: boolean;
  run?: () => void;
  /** Evaluated whenever the menu opens. */
  state?: () => ItemState;
  /** Makes this a submenu opener. */
  submenu?: MenuEntry[];
}

export type MenuEntry = MenuItem | { kind: 'separator' } | { kind: 'heading'; label: string };

export interface OpenOptions {
  axis?: 'x' | 'y';
  gap?: number;
  /** Where focus lands. 'menu' focuses the container (mouse opens). */
  focus?: 'first' | 'last' | 'menu' | 'none';
  /** Element focus goes back to when the menu closes. */
  returnFocus?: HTMLElement | null;
  /** Pointer-downs inside this element do not dismiss (the trigger). */
  ignore?: HTMLElement | null;
}

export interface MenuHandle {
  readonly el: HTMLElement;
  readonly isOpen: boolean;
  /** Item ids in order, for tests and hosts. */
  itemEls(): HTMLElement[];
  refresh(): void;
  open(anchor: Rect, opts?: OpenOptions): void;
  close(restoreFocus?: boolean): void;
  destroy(): void;
}

interface CreateMenuOptions {
  label: string;
  entries: MenuEntry[];
  container?: HTMLElement;
  onClose?: () => void;
  /** @internal */
  parent?: InternalMenu;
  /** @internal */
  parentItem?: HTMLElement;
}

interface InternalMenu extends MenuHandle {
  contains(node: Node | null): boolean;
  closeChild(): void;
  focusItem(el: HTMLElement | null): void;
  closeAll(restore: boolean): void;
}

interface Row {
  spec: MenuItem;
  el: HTMLElement;
  child: InternalMenu | null;
  /** Current visible label, lower-cased, for type-ahead. */
  text: string;
}

const TYPEAHEAD_MS = 700;
const SUBMENU_HOVER_MS = 140;

export function createMenu(opts: CreateMenuOptions): MenuHandle {
  return build(opts);
}

function build(opts: CreateMenuOptions): InternalMenu {
  const container = opts.container ?? document.body;
  const parent = opts.parent ?? null;

  const el = document.createElement('div');
  el.className = 'sl-menu';
  el.setAttribute('role', 'menu');
  el.setAttribute('aria-label', opts.label);
  el.tabIndex = -1;
  el.dataset.slMenu = opts.label;

  const hl = document.createElement('div');
  hl.className = 'sl-menu-hl';
  hl.setAttribute('aria-hidden', 'true');
  el.appendChild(hl);

  const rows: Row[] = [];
  let open = false;
  let returnFocus: HTMLElement | null = null;
  let ignoreEl: HTMLElement | null = null;
  let openChild: InternalMenu | null = null;
  let hoverTimer = 0;
  let typed = '';
  let typedTimer = 0;
  let onClose = opts.onClose;

  for (const entry of opts.entries) {
    if (entry.kind === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'sl-menu-sep';
      sep.setAttribute('role', 'separator');
      el.appendChild(sep);
      continue;
    }
    if (entry.kind === 'heading') {
      const h = document.createElement('div');
      h.className = 'sl-menu-heading';
      h.setAttribute('role', 'presentation');
      h.textContent = entry.label;
      el.appendChild(h);
      continue;
    }

    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'sl-menu-item';
    item.tabIndex = -1;
    item.dataset.id = entry.id;
    item.setAttribute('role', entry.role ?? 'menuitem');
    if (entry.danger) item.dataset.danger = 'true';
    if (entry.role && entry.role !== 'menuitem') item.setAttribute('aria-checked', 'false');

    const lead = document.createElement('span');
    lead.className = 'sl-menu-lead';
    if (entry.icon) lead.appendChild(svgIcon(entry.icon));
    else if (entry.role && entry.role !== 'menuitem') lead.appendChild(svgIcon(CHROME_ICONS.check, 'sl-icon sl-menu-check'));
    item.appendChild(lead);

    const label = document.createElement('span');
    label.className = 'sl-menu-label';
    label.textContent = entry.label;
    item.appendChild(label);

    if (entry.shortcut) {
      const kbd = document.createElement('kbd');
      kbd.className = 'sl-menu-kbd';
      kbd.textContent = entry.shortcut;
      item.appendChild(kbd);
      item.setAttribute('aria-keyshortcuts', entry.shortcut.replace(/\s+/g, ''));
    }

    if (entry.submenu) {
      item.setAttribute('aria-haspopup', 'menu');
      item.setAttribute('aria-expanded', 'false');
      item.appendChild(svgIcon(CHROME_ICONS.chevronRight, 'sl-icon sl-menu-chev'));
    }
    el.appendChild(item);
    const row: Row = { spec: entry, el: item, child: null, text: entry.label.toLowerCase() };
    rows.push(row);
  }

  const visibleRows = (): Row[] => rows.filter((r) => !r.el.hidden);

  function disabled(r: Row): boolean {
    return r.el.getAttribute('aria-disabled') === 'true';
  }

  function refresh(): void {
    for (const r of rows) {
      const st = r.spec.state?.() ?? {};
      r.el.hidden = !!st.hidden;
      const lbl = st.label ?? r.spec.label;
      const labelEl = r.el.querySelector('.sl-menu-label');
      if (labelEl && labelEl.textContent !== lbl) labelEl.textContent = lbl;
      r.text = lbl.toLowerCase();
      const dis = !!st.disabled;
      if (dis) r.el.setAttribute('aria-disabled', 'true');
      else r.el.removeAttribute('aria-disabled');
      if (dis && st.reason) {
        r.el.title = st.reason;
        r.el.setAttribute('aria-description', st.reason);
      } else {
        r.el.removeAttribute('title');
        r.el.removeAttribute('aria-description');
      }
      if (r.spec.role && r.spec.role !== 'menuitem') {
        r.el.setAttribute('aria-checked', String(!!st.checked));
      }
      r.child?.refresh();
    }
  }

  function moveHighlight(target: HTMLElement | null): void {
    if (!target) {
      el.removeAttribute('data-hl');
      return;
    }
    hl.style.transform = `translateY(${target.offsetTop}px)`;
    hl.style.height = `${target.offsetHeight}px`;
    el.dataset.hl = 'true';
  }

  function focusItem(target: HTMLElement | null): void {
    if (target) {
      target.focus({ preventScroll: false });
      moveHighlight(target);
    }
  }

  function closeChild(): void {
    window.clearTimeout(hoverTimer);
    if (openChild) {
      const c = openChild;
      openChild = null;
      c.close(false);
    }
    for (const r of rows) if (r.child) r.el.setAttribute('aria-expanded', 'false');
  }

  function openSub(r: Row, focus: 'first' | 'none'): void {
    if (!r.child || disabled(r)) return;
    if (openChild && openChild !== r.child) closeChild();
    openChild = r.child;
    r.el.setAttribute('aria-expanded', 'true');
    r.child.refresh();
    const rect = r.el.getBoundingClientRect();
    r.child.open(
      { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      { axis: 'x', gap: 2, focus, returnFocus: r.el }
    );
  }

  function activate(r: Row): void {
    if (disabled(r)) return;
    if (r.child) {
      openSub(r, 'first');
      return;
    }
    // Close first so focus is back on the trigger / canvas before the action
    // runs; actions that open prompts or editors then steal it legitimately.
    closeAll(true);
    r.spec.run?.();
  }

  function closeAll(restore: boolean): void {
    if (parent) parent.closeAll(restore);
    else close(restore);
  }

  function step(delta: 1 | -1, from: HTMLElement | null): void {
    const list = visibleRows();
    if (list.length === 0) return;
    const i = from ? list.findIndex((r) => r.el === from) : -1;
    const next = i === -1 ? (delta === 1 ? 0 : list.length - 1) : (i + delta + list.length) % list.length;
    focusItem(list[next]!.el);
  }

  function typeahead(ch: string, from: HTMLElement | null): void {
    window.clearTimeout(typedTimer);
    typed += ch.toLowerCase();
    typedTimer = window.setTimeout(() => (typed = ''), TYPEAHEAD_MS);
    const list = visibleRows();
    const cur = from ? list.findIndex((r) => r.el === from) : -1;
    // A single repeated letter cycles; a longer prefix stays on a match.
    const start = typed.length === 1 ? cur + 1 : Math.max(cur, 0);
    for (let k = 0; k < list.length; k++) {
      const r = list[(start + k) % list.length]!;
      if (r.text.startsWith(typed)) {
        focusItem(r.el);
        return;
      }
    }
  }

  function onKeyDown(e: KeyboardEvent): void {
    // Nothing typed into a menu may leak to canvas shortcuts.
    e.stopPropagation();
    // Key events normally target the focused item; fall back to the focused
    // element when one lands on the container itself.
    const origin = (e.target === el ? document.activeElement : e.target) as HTMLElement | null;
    const target = (origin?.closest?.('.sl-menu-item') as HTMLElement | null) ?? null;
    const row = target ? rows.find((r) => r.el === target) : undefined;

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        step(1, target);
        return;
      case 'ArrowUp':
        e.preventDefault();
        step(-1, target);
        return;
      case 'Home':
        e.preventDefault();
        focusItem(visibleRows()[0]?.el ?? null);
        return;
      case 'End': {
        e.preventDefault();
        const list = visibleRows();
        focusItem(list[list.length - 1]?.el ?? null);
        return;
      }
      case 'ArrowRight':
        if (row?.child) {
          e.preventDefault();
          openSub(row, 'first');
        }
        return;
      case 'ArrowLeft':
        if (parent) {
          e.preventDefault();
          close(true);
        }
        return;
      case 'Escape':
        e.preventDefault();
        close(true);
        return;
      case 'Tab':
        e.preventDefault();
        closeAll(true);
        return;
      case 'Enter':
        e.preventDefault();
        if (row) activate(row);
        return;
      case ' ':
        e.preventDefault();
        if (typed) typeahead(' ', target);
        else if (row) activate(row);
        return;
      default:
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          typeahead(e.key, target);
        }
    }
  }

  el.addEventListener('keydown', onKeyDown);

  el.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest('.sl-menu-item') as HTMLElement | null;
    const row = target ? rows.find((r) => r.el === target) : undefined;
    if (row) activate(row);
  });

  el.addEventListener('pointermove', (e) => {
    const target = (e.target as HTMLElement).closest('.sl-menu-item') as HTMLElement | null;
    if (!target) return;
    const row = rows.find((r) => r.el === target);
    if (!row) return;
    if (document.activeElement !== target) focusItem(target);
    window.clearTimeout(hoverTimer);
    if (row.child) {
      if (openChild !== row.child) hoverTimer = window.setTimeout(() => openSub(row, 'none'), SUBMENU_HOVER_MS);
    } else if (openChild) {
      hoverTimer = window.setTimeout(closeChild, SUBMENU_HOVER_MS);
    }
  });

  el.addEventListener('focusin', (e) => {
    const t = (e.target as HTMLElement).closest('.sl-menu-item') as HTMLElement | null;
    moveHighlight(t);
  });

  el.addEventListener('contextmenu', (e) => e.preventDefault());

  // -- dismissal ---------------------------------------------------------

  const onPointerDown = (e: Event): void => {
    const t = e.target as Node | null;
    if (self.contains(t)) return;
    if (ignoreEl && t && ignoreEl.contains(t)) return;
    close(true);
  };
  const onScroll = (e: Event): void => {
    if (self.contains(e.target as Node | null)) return;
    close(true);
  };
  const onDismiss = (): void => close(true);

  function listen(on: boolean): void {
    const m = on ? 'addEventListener' : 'removeEventListener';
    // Only the root menu listens; children are covered by `contains`.
    if (parent) return;
    document[m]('pointerdown', onPointerDown, true);
    document[m]('contextmenu', onPointerDown, true);
    document[m]('scroll', onScroll, true);
    document[m]('wheel', onScroll, { capture: true, passive: true } as AddEventListenerOptions);
    window[m]('blur', onDismiss);
    window[m]('resize', onDismiss);
  }

  function openMenu(anchor: Rect, o: OpenOptions = {}): void {
    if (!el.isConnected) container.appendChild(el);
    returnFocus = o.returnFocus ?? null;
    ignoreEl = o.ignore ?? null;
    typed = '';
    if (!parent) refresh();

    // Measure with the menu laid out but invisible.
    el.style.maxHeight = '';
    el.style.left = '0px';
    el.style.top = '0px';
    el.removeAttribute('data-open');
    el.dataset.measuring = 'true';
    const r = el.getBoundingClientRect();
    delete el.dataset.measuring;

    const place = placeMenu({
      anchor,
      size: { w: r.width, h: r.height },
      viewport: { w: window.innerWidth, h: window.innerHeight },
      axis: o.axis ?? 'y',
      gap: o.gap ?? 0,
    });
    el.style.left = `${Math.round(place.x)}px`;
    el.style.top = `${Math.round(place.y)}px`;
    if (place.maxHeight !== null) el.style.maxHeight = `${Math.floor(place.maxHeight)}px`;
    el.dataset.sideY = place.flippedY ? 'up' : 'down';
    el.dataset.sideX = place.flippedX ? 'left' : 'right';

    const was = open;
    open = true;
    el.dataset.open = 'true';
    if (!was) listen(true);

    const list = visibleRows();
    const f = o.focus ?? 'menu';
    if (f === 'first') focusItem(list[0]?.el ?? null);
    else if (f === 'last') focusItem(list[list.length - 1]?.el ?? null);
    else if (f === 'menu') el.focus({ preventScroll: true });
  }

  function close(restoreFocus = true): void {
    if (!open) return;
    closeChild();
    open = false;
    el.removeAttribute('data-open');
    el.removeAttribute('data-hl');
    listen(false);
    window.clearTimeout(typedTimer);
    const back = returnFocus;
    returnFocus = null;
    if (parent && opts.parentItem) {
      opts.parentItem.setAttribute('aria-expanded', 'false');
      if (restoreFocus && back) back.focus({ preventScroll: true });
    } else if (restoreFocus && back && back.isConnected) {
      back.focus({ preventScroll: true });
    }
    onClose?.();
  }

  const self: InternalMenu = {
    el,
    get isOpen() {
      return open;
    },
    itemEls: () => rows.map((r) => r.el),
    refresh,
    open: openMenu,
    close,
    destroy() {
      close(false);
      for (const r of rows) r.child?.destroy();
      el.remove();
      onClose = undefined;
    },
    contains(node) {
      if (!node) return false;
      if (el.contains(node)) return true;
      return rows.some((r) => r.child?.contains(node));
    },
    closeChild,
    focusItem,
    closeAll,
  };
  // Submenus are built once, now that `self` exists to be their parent.
  for (const r of rows) {
    if (r.spec.submenu) {
      r.child = build({ label: r.spec.label, entries: r.spec.submenu, container, parent: self, parentItem: r.el });
    }
  }
  return self;
}

// ---------------------------------------------------------------------------
// Edit actions
// ---------------------------------------------------------------------------

export type ExportFormat = 'png' | 'svg' | 'json';

export interface EditActions {
  copy(ids: readonly ShapeId[]): void;
  cut(ids: readonly ShapeId[]): void;
  /** `at` is a world point to paste at; omitted pastes with a small offset. */
  paste(at?: Vec): void;
  canPaste(): boolean;
  duplicate(ids: readonly ShapeId[]): void;
  group(ids: readonly ShapeId[]): void;
  ungroup(ids: readonly ShapeId[]): void;
  addLink(ids: readonly ShapeId[]): void;
  exportAs(format: ExportFormat, scope: ExportScope): void | Promise<void>;
}

interface ClipboardData {
  shapes: Shape[];
  pastes: number;
}

function depthIn(s: Shape, set: ReadonlySet<ShapeId>, get: (id: ShapeId) => Shape | undefined): number {
  let d = 0;
  let p = s.parent;
  while (p !== null && set.has(p)) {
    d++;
    p = get(p)?.parent ?? null;
  }
  return d;
}

/**
 * Save an exported file. Goes through the host's `saveFile` when one is
 * registered (the desktop app shows a native Save dialog), so menu exports
 * and command-palette exports behave the same; otherwise a browser download.
 */
export function downloadBlob(blob: Blob, filename: string): void | Promise<void> {
  const hostSave = getCommandHost().saveFile;
  if (hostSave) return hostSave(blob, filename);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Only these schemes may be stored as a link; blocks `javascript:` and friends. */
export function parseLinkHref(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(candidate);
    return ['http:', 'https:', 'mailto:'].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

export function createEditActions(editor: Editor, overrides: Partial<EditActions> = {}): EditActions {
  const { store } = editor;
  const clip: ClipboardData = { shapes: [], pastes: 0 };

  const snapshot = (ids: readonly ShapeId[]): Shape[] => {
    const set = new Set<ShapeId>();
    for (const id of ids) for (const s of store.withDescendants(id)) set.add(s.id);
    return store
      .ordered()
      .filter((s) => set.has(s.id))
      .map((s, i) => ({ s, i, d: depthIn(s, set, (id) => store.get(id)) }))
      .sort((a, b) => a.d - b.d || a.i - b.i)
      .map((e) => structuredClone(e.s) as Shape);
  };

  const base: EditActions = {
    copy(ids) {
      const shapes = snapshot(ids);
      if (shapes.length === 0) return;
      clip.shapes = shapes;
      clip.pastes = 0;
      editor.toast(`Copied ${ids.length} ${ids.length === 1 ? 'shape' : 'shapes'}`);
    },
    cut(ids) {
      const unlocked = ids.filter((id) => !store.get(id)?.locked);
      if (unlocked.length === 0) return;
      const shapes = snapshot(unlocked);
      clip.shapes = shapes;
      clip.pastes = 0;
      deleteShapes(store, unlocked);
      editor.selection.clear();
    },
    canPaste: () => clip.shapes.length > 0,
    paste(at) {
      if (clip.shapes.length === 0) return;
      const set = new Set(clip.shapes.map((s) => s.id));
      const roots = clip.shapes.filter((s) => s.parent === null || !set.has(s.parent));
      const minX = Math.min(...roots.map((s) => s.x));
      const minY = Math.min(...roots.map((s) => s.y));
      clip.pastes++;
      const step = 16 * clip.pastes;
      const dx = at ? at.x - minX : step;
      const dy = at ? at.y - minY : step;

      const map = new Map<ShapeId, ShapeId>();
      const created: ShapeId[] = [];
      store.transact('Paste', (tx: Mutator) => {
        for (const s of clip.shapes) {
          const c = structuredClone(s) as Partial<Shape> & { type: Shape['type'] };
          delete c.id;
          delete c.index;
          Object.assign(c, translatePatch(s, dx, dy));
          c.parent = s.parent !== null && map.has(s.parent) ? (map.get(s.parent) as ShapeId) : null;
          const added = tx.add(c);
          map.set(s.id, added.id);
          if (c.parent === null) created.push(added.id);
        }
        for (const s of clip.shapes) {
          if (s.type !== 'arrow') continue;
          const nid = map.get(s.id);
          if (!nid) continue;
          const fix: Record<string, unknown> = {};
          for (const key of ['start', 'end'] as const) {
            const t = s[key];
            if (t.kind === 'bound' && map.has(t.shape)) fix[key] = { ...t, shape: map.get(t.shape) };
          }
          if (Object.keys(fix).length) tx.update(nid, fix as Partial<Shape>);
        }
      });
      editor.selection.set(created);
    },
    duplicate(ids) {
      const unlocked = ids.filter((id) => store.get(id));
      if (unlocked.length === 0) return;
      // Reuse paste's machinery so duplicate and copy+paste behave alike.
      const saved = clip.shapes;
      const savedPastes = clip.pastes;
      clip.shapes = snapshot(unlocked);
      clip.pastes = 0;
      base.paste();
      clip.shapes = saved;
      clip.pastes = savedPastes;
    },
    group(ids) {
      const shapes = ids.map((id) => store.get(id)).filter((s): s is Shape => !!s);
      const b = editor.selection.bounds;
      if (shapes.length < 2 || !b) return;
      const parent = shapes[0]!.parent;
      if (shapes.some((s) => s.parent !== parent)) return;
      let gid: ShapeId | null = null;
      store.transact('Group', (tx) => {
        const g = tx.add({
          type: 'group',
          parent,
          x: b.x,
          y: b.y,
          w: b.w,
          h: b.h,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
        } as Partial<Shape> & { type: 'group' });
        gid = g.id;
        for (const s of shapes) tx.reparent(s.id, g.id);
      });
      if (gid) editor.selection.set([gid]);
    },
    ungroup(ids) {
      const groups = ids.map((id) => store.get(id)).filter((s): s is Shape => !!s && s.type === 'group');
      if (groups.length === 0) return;
      const freed: ShapeId[] = [];
      store.transact('Ungroup', (tx) => {
        for (const g of groups) {
          for (const child of store.childrenOf(g.id)) {
            tx.reparent(child.id, g.parent);
            freed.push(child.id);
          }
          // Children are re-parented first: remove() takes descendants with it.
          tx.remove(g.id);
        }
      });
      editor.selection.set(freed);
    },
    addLink(ids) {
      if (ids.length === 0) return;
      const first = store.get(ids[0]!);
      const current = first?.link?.kind === 'url' ? first.link.href : '';
      const answer = typeof window.prompt === 'function' ? window.prompt('Link address (leave empty to remove)', current) : null;
      if (answer === null) return;
      if (answer.trim() === '') {
        for (const id of ids) editor.setLink(id, null);
        return;
      }
      const href = parseLinkHref(answer);
      if (!href) {
        editor.toast('That is not a web or email address');
        return;
      }
      for (const id of ids) editor.setLink(id, { kind: 'url', href });
    },
    async exportAs(format, scope) {
      const doc = store.doc;
      const name = sanitiseFileName(doc.title);
      try {
        if (format === 'json') {
          await downloadBlob(exportJson(doc), `${name}.slate.json`);
          return;
        }
        const common = {
          doc,
          pageId: store.pageId,
          scope,
          theme: editor.theme.resolve,
          dark: editor.theme.effective === 'dark',
          padding: 16,
        };
        if (format === 'png') {
          const r = await exportPng({ ...common, scale: 2 });
          await downloadBlob(r.blob, `${name}.png`);
        } else {
          const r = await exportSvg(common);
          await downloadBlob(r.blob, `${name}.svg`);
        }
      } catch (err) {
        editor.toast(`Export failed: ${(err as Error)?.message ?? String(err)}`);
      }
    },
  };
  return { ...base, ...overrides };
}

// ---------------------------------------------------------------------------
// Shared entry builders
// ---------------------------------------------------------------------------

/** Tidy groups for menus: TIDY_MENU is flat, menus want headings. */
export function groupTidyMenu(items: readonly TidyMenuItem[] = TIDY_MENU): { heading: string; items: TidyMenuItem[] }[] {
  const names: Record<string, string> = { tidy: 'Arrange', grid: 'Arrange', graph: 'Arrange', align: 'Align', distribute: 'Distribute', match: 'Match size' };
  const out: { heading: string; items: TidyMenuItem[] }[] = [];
  for (const it of items) {
    const heading = names[it.op.kind] ?? 'Tidy';
    const last = out[out.length - 1];
    if (last && last.heading === heading) last.items.push(it);
    else out.push({ heading, items: [it] });
  }
  return out;
}

export function tidyReason(minSelection: number, n: number): string | undefined {
  if (n >= minSelection) return undefined;
  return `Select at least ${minSelection} shapes (${n} selected)`;
}

export function tidyEntries(editor: Editor, withHeadings: boolean): MenuEntry[] {
  const out: MenuEntry[] = [];
  groupTidyMenu().forEach((g, i) => {
    if (withHeadings) out.push({ kind: 'heading', label: g.heading });
    else if (i > 0) out.push({ kind: 'separator' });
    for (const it of g.items) {
      out.push({
        kind: 'item',
        id: `tidy:${it.label}`,
        label: it.label,
        ...(it.shortcut ? { shortcut: it.shortcut } : {}),
        run: () => runTidy(editor, it.op),
        state: () => {
          const reason = tidyReason(it.minSelection, editor.selection.ids.length);
          return reason ? { disabled: true, reason } : {};
        },
      });
    }
  });
  return out;
}

export const BACKGROUND_STYLES: { kind: BackgroundStyle['kind']; label: string }[] = [
  { kind: 'dots', label: 'Dots' },
  { kind: 'grid', label: 'Grid' },
  { kind: 'lines', label: 'Lines' },
  { kind: 'iso', label: 'Isometric' },
  { kind: 'none', label: 'Plain' },
];

export function backgroundEntries(editor: Editor): MenuEntry[] {
  return BACKGROUND_STYLES.map((b) => ({
    kind: 'item' as const,
    id: `bg:${b.kind}`,
    label: b.label,
    role: 'menuitemradio' as const,
    run: () => {
      const bg = editor.store.page.background;
      editor.store.setBackground({ ...bg, kind: b.kind });
      editor.renderer.invalidate('all');
    },
    state: () => ({ checked: editor.store.page.background.kind === b.kind }),
  }));
}

// ---------------------------------------------------------------------------
// Context menu
// ---------------------------------------------------------------------------

export interface ContextMenuOptions {
  /** Override any edit action (e.g. a host with a real system clipboard). */
  actions?: Partial<EditActions>;
  container?: HTMLElement;
  onClose?: () => void;
}

export interface ContextMenuHandle {
  /** Open programmatically at client coordinates. */
  openAt(clientX: number, clientY: number, mode?: 'auto' | 'selection' | 'canvas'): void;
  close(): void;
  readonly isOpen: boolean;
  readonly actions: EditActions;
  /** The two menus, for tests and hosts that style them. */
  readonly selectionMenu: MenuHandle;
  readonly canvasMenu: MenuHandle;
  destroy(): void;
}

export function mountContextMenu(editor: Editor, opts: ContextMenuOptions = {}): ContextMenuHandle {
  const actions = createEditActions(editor, opts.actions);
  const ids = (): readonly ShapeId[] => editor.selection.ids;
  const n = (): number => editor.selection.ids.length;
  const allLocked = (): boolean => editor.selection.shapes.length > 0 && editor.selection.shapes.every((s) => s.locked);
  let pasteAt: Vec | undefined;

  const selectionOnly = (reason = 'Select a shape first'): ItemState => (n() === 0 ? { disabled: true, reason } : {});
  const editable = (): ItemState => (allLocked() ? { disabled: true, reason: 'Unlock the selection first' } : selectionOnly());

  const pasteItem = (): MenuItem => ({
    kind: 'item',
    id: 'paste',
    label: 'Paste',
    shortcut: 'Ctrl+V',
    run: () => actions.paste(pasteAt),
    state: () => (actions.canPaste() ? {} : { disabled: true, reason: 'Nothing copied yet' }),
  });

  const order = (label: string, id: string, to: 'front' | 'back' | 'forward' | 'backward'): MenuItem => ({
    kind: 'item',
    id,
    label,
    run: () =>
      editor.store.transact(label, (tx) => {
        // Front-ward moves keep the selection's internal order; back-ward
        // moves are applied in reverse for the same reason.
        const sel = editor.selection.ids
          .map((i) => editor.store.get(i))
          .filter((s): s is Shape => !!s && !s.locked)
          .sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0))
          .map((s) => s.id);
        const seq = to === 'front' || to === 'forward' ? sel : [...sel].reverse();
        for (const id of seq) tx.reorder(id, to);
      }),
    state: editable,
  });

  const selectionEntries: MenuEntry[] = [
    { kind: 'item', id: 'cut', label: 'Cut', shortcut: 'Ctrl+X', run: () => actions.cut(ids()), state: editable },
    { kind: 'item', id: 'copy', label: 'Copy', shortcut: 'Ctrl+C', run: () => actions.copy(ids()), state: () => selectionOnly() },
    pasteItem(),
    { kind: 'item', id: 'duplicate', label: 'Duplicate', shortcut: 'Ctrl+D', run: () => actions.duplicate(ids()), state: editable },
    { kind: 'item', id: 'delete', label: 'Delete', shortcut: 'Del', danger: true, run: () => deleteShapes(editor.store, [...ids()]), state: editable },
    { kind: 'separator' },
    order('Bring to front', 'front', 'front'),
    order('Bring forward', 'forward', 'forward'),
    order('Send backward', 'backward', 'backward'),
    order('Send to back', 'back', 'back'),
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'lock',
      label: 'Lock',
      run: () => {
        const lock = !allLocked();
        editor.store.transact(lock ? 'Lock' : 'Unlock', (tx) => tx.updateMany(ids(), { locked: lock }));
      },
      state: () => (n() === 0 ? { disabled: true, reason: 'Select a shape first' } : { label: allLocked() ? 'Unlock' : 'Lock' }),
    },
    {
      kind: 'item',
      id: 'group',
      label: 'Group',
      run: () => {
        const shapes = editor.selection.shapes;
        if (shapes.length === 1 && shapes[0]!.type === 'group') actions.ungroup(ids());
        else actions.group(ids());
      },
      state: () => {
        const shapes = editor.selection.shapes;
        if (shapes.length === 1 && shapes[0]!.type === 'group') return { label: 'Ungroup' };
        if (shapes.length < 2) return { disabled: true, reason: `Select at least 2 shapes to group (${shapes.length} selected)` };
        if (shapes.some((s) => s.parent !== shapes[0]!.parent)) return { disabled: true, reason: 'These shapes are in different frames' };
        return {};
      },
    },
    {
      kind: 'item',
      id: 'link',
      label: 'Add link…',
      run: () => actions.addLink(ids()),
      state: () => {
        if (n() === 0) return { disabled: true, reason: 'Select a shape first' };
        const first = editor.selection.shapes[0];
        return { label: first?.link ? 'Edit link…' : 'Add link…' };
      },
    },
    { kind: 'separator' },
    { kind: 'item', id: 'tidy', label: 'Tidy', submenu: tidyEntries(editor, true) },
    {
      kind: 'item',
      id: 'zoom-selection',
      label: 'Zoom to selection',
      shortcut: 'Shift+2',
      run: () => editor.zoomToSelection(),
      state: () => selectionOnly(),
    },
    {
      kind: 'item',
      id: 'export',
      label: 'Export selection',
      submenu: [
        { kind: 'item', id: 'export:png', label: 'PNG image', run: () => void actions.exportAs('png', { kind: 'selection', ids: [...ids()] }) },
        { kind: 'item', id: 'export:svg', label: 'SVG vector', run: () => void actions.exportAs('svg', { kind: 'selection', ids: [...ids()] }) },
      ],
      state: () => selectionOnly(),
    },
  ];

  const canvasEntries: MenuEntry[] = [
    pasteItem(),
    { kind: 'item', id: 'select-all', label: 'Select all', shortcut: 'Ctrl+A', run: () => editor.selection.selectAll() },
    { kind: 'separator' },
    { kind: 'item', id: 'zoom-fit', label: 'Zoom to fit', shortcut: 'Shift+1', run: () => editor.zoomToFit() },
    { kind: 'item', id: 'zoom-100', label: 'Zoom to 100%', run: () => editor.resetZoom() },
    { kind: 'item', id: 'find-work', label: 'Find my work', shortcut: 'Home', run: () => void editor.findNearestWork() },
    { kind: 'separator' },
    { kind: 'item', id: 'background', label: 'Background', submenu: backgroundEntries(editor) },
  ];

  const host = editor.host;
  const returnFocus = (): HTMLElement => host;
  const selectionMenu = createMenu({ label: 'Shape actions', entries: selectionEntries, ...(opts.container ? { container: opts.container } : {}), ...(opts.onClose ? { onClose: opts.onClose } : {}) });
  const canvasMenu = createMenu({ label: 'Canvas actions', entries: canvasEntries, ...(opts.container ? { container: opts.container } : {}), ...(opts.onClose ? { onClose: opts.onClose } : {}) });

  function worldAt(clientX: number, clientY: number): Vec {
    const r = host.getBoundingClientRect();
    return editor.tools.toWorld({ x: clientX - r.left, y: clientY - r.top });
  }

  function insideSelection(w: Vec): boolean {
    const b = editor.selection.bounds;
    return !!b && w.x >= b.x && w.x <= b.x + b.w && w.y >= b.y && w.y <= b.y + b.h;
  }

  function openAt(clientX: number, clientY: number, mode: 'auto' | 'selection' | 'canvas' = 'auto'): void {
    selectionMenu.close(false);
    canvasMenu.close(false);
    const world = worldAt(clientX, clientY);
    let useSelection = mode === 'selection';
    if (mode === 'auto') {
      const hit = editor.hitTest(world);
      if (hit) {
        if (!editor.selection.has(hit.id)) editor.selection.set([hit.id]);
        useSelection = true;
      } else if (!editor.selection.isEmpty && insideSelection(world)) {
        useSelection = true;
      } else {
        editor.selection.clear();
      }
    }
    if (mode === 'selection' && editor.selection.isEmpty) useSelection = false;
    pasteAt = useSelection ? undefined : world;
    const menu = useSelection ? selectionMenu : canvasMenu;
    menu.open({ x: clientX, y: clientY, w: 0, h: 0 }, { focus: 'first', returnFocus: returnFocus() });
  }

  const onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    // Keyboard-invoked context menus report (0,0): anchor to the selection.
    if (e.button === 0 && e.clientX === 0 && e.clientY === 0) {
      openFromKeyboard();
      return;
    }
    openAt(e.clientX, e.clientY);
  };

  function openFromKeyboard(): void {
    const r = host.getBoundingClientRect();
    const b = editor.selection.bounds;
    let x = r.left + r.width / 2;
    let y = r.top + r.height / 2;
    if (b) {
      const c = worldToScreen(editor.camera, editor.vw, editor.vh, { x: b.x + b.w / 2, y: b.y + b.h / 2 });
      x = Math.min(Math.max(r.left + c.x, r.left + 8), r.right - 8);
      y = Math.min(Math.max(r.top + c.y, r.top + 8), r.bottom - 8);
    }
    openAt(x, y, editor.selection.isEmpty ? 'canvas' : 'selection');
  }

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      openFromKeyboard();
    }
  };

  host.addEventListener('contextmenu', onContextMenu);
  host.addEventListener('keydown', onKey);

  return {
    openAt,
    close() {
      selectionMenu.close(true);
      canvasMenu.close(true);
    },
    get isOpen() {
      return selectionMenu.isOpen || canvasMenu.isOpen;
    },
    actions,
    selectionMenu,
    canvasMenu,
    destroy() {
      host.removeEventListener('contextmenu', onContextMenu);
      host.removeEventListener('keydown', onKey);
      selectionMenu.destroy();
      canvasMenu.destroy();
    },
  };
}

/** Kept so hosts can type a geo kind picker without importing core types. */
export type { GeoKind };
