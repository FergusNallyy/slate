/**
 * Pages: a tab strip for `doc.pages`.
 *
 * Two layers, kept separate on purpose:
 *  - Pure operations (exported, unit-tested): add, rename, duplicate, delete,
 *    move, and the drag-slot maths. They take a Store and nothing else.
 *  - mountPages(): builds the DOM once and reconciles it in place. A tab being
 *    renamed is never rebuilt underneath the user.
 *
 * Page identity: Slate has no reorder primitive for pages, so movePage() is
 * expressed as a remove + insert of the same page in ONE store.applyPatches()
 * call. That is one notification and one undo entry, and the page object (and
 * its shapes record) is reused, not copied. It then restores the active page,
 * because removing the active page makes the store fall back to the first.
 *
 * Deleting is destructive and undo is per-document, so a non-empty page asks
 * first and the last page can never be deleted.
 *
 * Keyboard: arrows/Home/End move between tabs, Enter or Space activates,
 * F2 renames, Delete deletes, Ctrl+Shift+Left/Right reorders.
 */

import type { Page, PageId, Shape, ShapeId } from '@/core/types';
import type { Store } from '@/core/store';
import type { Editor } from '@/editor';
import { createPageId, createShapeId } from '@/core/ids';
import './panels.css';

// ---------------------------------------------------------------------------
// Pure operations
// ---------------------------------------------------------------------------

export function pageIsEmpty(page: Page): boolean {
  for (const _ in page.shapes) return false;
  return true;
}

export function shapeCount(page: Page): number {
  return Object.keys(page.shapes).length;
}

export function canDeletePage(store: Store): boolean {
  return store.doc.pages.length > 1;
}

/** Add an empty page and make it current. */
export function addPageOp(store: Store): Page {
  const page = store.addPage();
  store.setPage(page.id);
  return page;
}

/** Trim and apply a name. Blank or unchanged names are refused (returns false). */
export function renamePageOp(store: Store, id: PageId, name: string): boolean {
  const next = name.trim();
  const page = store.doc.pages.find((p) => p.id === id);
  if (!page || next === '' || next === page.name) return false;
  store.renamePage(id, next);
  return true;
}

function clonePage<T>(value: T): T {
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : (JSON.parse(JSON.stringify(value)) as T);
}

/**
 * Deep copy of a page's shapes under fresh ids, with every intra-page reference
 * remapped (parent, bound arrow ends, shape and frame links) so the copy is
 * self-contained and shares no ids with the original.
 */
export function cloneShapes(
  shapes: Record<ShapeId, Shape>,
  sourcePage: PageId,
  targetPage: PageId,
): Record<ShapeId, Shape> {
  const map = new Map<ShapeId, ShapeId>();
  for (const id of Object.keys(shapes)) map.set(id, createShapeId());
  const re = (id: ShapeId): ShapeId => map.get(id) ?? id;
  const out: Record<ShapeId, Shape> = {};
  for (const [id, original] of Object.entries(shapes)) {
    const s = clonePage(original) as Shape;
    const newId = re(id);
    (s as { id: ShapeId }).id = newId;
    s.parent = s.parent === null ? null : (map.get(s.parent) ?? null);
    if (s.type === 'arrow') {
      if (s.start.kind === 'bound') s.start.shape = re(s.start.shape);
      if (s.end.kind === 'bound') s.end.shape = re(s.end.shape);
    }
    if (s.link) {
      if (s.link.kind === 'frame') s.link.target = re(s.link.target);
      else if (s.link.kind === 'shape' && (s.link.page === undefined || s.link.page === sourcePage)) {
        s.link.target = re(s.link.target);
        if (s.link.page !== undefined) s.link.page = targetPage;
      }
    }
    out[newId] = s;
  }
  return out;
}

/** Duplicate a page right after the original and make the copy current. One undo entry. */
export function duplicatePage(store: Store, id: PageId): Page | null {
  const at = store.doc.pages.findIndex((p) => p.id === id);
  const source = store.doc.pages[at];
  if (!source) return null;
  const newId = createPageId();
  const copy: Page = {
    id: newId,
    name: `${source.name} copy`,
    shapes: cloneShapes(source.shapes, source.id, newId),
    camera: { ...source.camera },
    background: clonePage(source.background),
  };
  store.applyPatches([{ op: 'page', before: null, after: copy, at: at + 1 }], false);
  store.setPage(newId);
  return store.doc.pages.find((p) => p.id === newId) ?? null;
}

export type DeleteResult = 'deleted' | 'refused-last' | 'cancelled' | 'missing';

export type ConfirmFn = (message: string) => boolean | Promise<boolean>;

export function deleteMessage(page: Page): string {
  const n = shapeCount(page);
  return `Delete page "${page.name}" and its ${n} shape${n === 1 ? '' : 's'}? Undo is per document, so this affects the whole board history.`;
}

/**
 * Delete a page. Refuses the last page outright; asks first when the page has
 * shapes. With no `confirm`, a non-empty page is NOT deleted (fail safe).
 * Synchronous when `confirm` is; a Promise otherwise.
 */
export function deletePage(store: Store, id: PageId, confirm?: ConfirmFn): DeleteResult | Promise<DeleteResult> {
  if (!canDeletePage(store)) return 'refused-last';
  const page = store.doc.pages.find((p) => p.id === id);
  if (!page) return 'missing';
  const run = (): DeleteResult => {
    // The doc may have changed while a confirm dialog was open.
    if (!canDeletePage(store)) return 'refused-last';
    if (!store.doc.pages.some((p) => p.id === id)) return 'missing';
    store.removePage(id);
    return 'deleted';
  };
  if (pageIsEmpty(page)) return run();
  if (!confirm) return 'cancelled';
  const answer = confirm(deleteMessage(page));
  if (typeof answer === 'boolean') return answer ? run() : 'cancelled';
  return answer.then((ok) => (ok ? run() : 'cancelled'));
}

/** Ids after moving `from` so it ends up at index `to` (clamped). */
export function reorderIds<T>(ids: readonly T[], from: number, to: number): T[] {
  const out = ids.slice();
  if (from < 0 || from >= out.length) return out;
  const [moved] = out.splice(from, 1);
  out.splice(Math.min(Math.max(to, 0), out.length), 0, moved as T);
  return out;
}

/**
 * Move a page to `to` (its index after the move). One notification, one undo
 * entry; the active page is preserved.
 */
export function movePage(store: Store, id: PageId, to: number): boolean {
  const pages = store.doc.pages;
  const from = pages.findIndex((p) => p.id === id);
  const target = Math.min(Math.max(to, 0), pages.length - 1);
  if (from < 0 || from === target || pages.length < 2) return false;
  const page = pages[from] as Page;
  const active = store.pageId;
  store.applyPatches(
    [
      { op: 'page', before: { ...page }, after: null, at: from },
      { op: 'page', before: null, after: { ...page }, at: target },
    ],
    false,
  );
  if (store.pageId !== active) store.setPage(active);
  return true;
}

/**
 * Insertion slot (0..n) for a pointer at `x`, given the horizontal midpoint of
 * every tab in order. Slot k means "before tab k"; slot n means "at the end".
 */
export function dropSlotFromX(midpoints: readonly number[], x: number): number {
  let slot = 0;
  for (const m of midpoints) {
    if (x > m) slot += 1;
    else break;
  }
  return slot;
}

/** The index a page ends up at when dragged from `from` and dropped in `slot`. */
export function slotToIndex(from: number, slot: number): number {
  return slot > from ? slot - 1 : slot;
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

export interface PagesOptions {
  /** Ask before deleting a non-empty page. Defaults to window.confirm. */
  confirm?: ConfirmFn;
  placement?: 'absolute' | 'static';
  className?: string;
}

export interface PagesHandle {
  readonly el: HTMLElement;
  /** Begin inline rename of a page (the active one by default). */
  rename(id?: PageId): void;
  destroy(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function icon(doc: Document, d: string): SVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

const ICON_ADD = 'M8 3v10M3 8h10';
const ICON_DUP = 'M5.5 5.5h7v7h-7zM3.5 10.5v-7h7';
const ICON_DEL = 'M3.5 4.5h9M6.5 4.5v-1.5h3v1.5M5 4.5l.5 8h5l.5-8';

const DRAG_THRESHOLD = 5;

export function mountPages(host: HTMLElement, editor: Editor, opts: PagesOptions = {}): PagesHandle {
  const doc = host.ownerDocument;
  const win: Window = doc.defaultView ?? window;
  const store = editor.store;
  const confirmFn: ConfirmFn | undefined =
    opts.confirm ?? (typeof win.confirm === 'function' ? (m) => win.confirm(m) : undefined);

  const root = doc.createElement('div');
  root.className =
    'pages' + (opts.placement === 'static' ? ' is-static' : '') + (opts.className ? ' ' + opts.className : '');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Pages');

  const tablist = doc.createElement('div');
  tablist.className = 'pg-tabs';
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', 'Pages');
  const dropMark = doc.createElement('div');
  dropMark.className = 'pg-drop';
  dropMark.hidden = true;
  tablist.append(dropMark);

  const actions = doc.createElement('div');
  actions.className = 'pg-actions';
  const offs: Array<() => void> = [];

  function button(label: string, path: string, onClick: () => void): HTMLButtonElement {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'pg-btn';
    b.setAttribute('aria-label', label);
    b.title = label;
    b.append(icon(doc, path));
    b.addEventListener('click', onClick);
    offs.push(() => b.removeEventListener('click', onClick));
    return b;
  }

  const toast = (m: string): void => editor.toast?.(m);

  function activate(id: PageId): void {
    if (id === store.pageId) return;
    // Ids are unique, but a stale selection from another page must not linger.
    editor.selection.clear();
    store.setPage(id);
  }

  async function removePage(id: PageId): Promise<void> {
    const result = await deletePage(store, id, confirmFn);
    if (result === 'refused-last') toast('A board needs at least one page');
  }

  const addBtn = button('Add page', ICON_ADD, () => {
    editor.selection.clear();
    const page = addPageOp(store);
    focusTab(page.id);
  });
  const dupBtn = button('Duplicate page', ICON_DUP, () => {
    editor.selection.clear();
    duplicatePage(store, store.pageId);
  });
  const delBtn = button('Delete page', ICON_DEL, () => void removePage(store.pageId));
  actions.append(addBtn, dupBtn, delBtn);
  root.append(tablist, actions);
  host.append(root);

  // -- reconcile ---------------------------------------------------------

  const tabs = new Map<PageId, HTMLElement>();
  let rovingId: PageId | null = null;
  let signature = '';
  let editing: { id: PageId; input: HTMLInputElement; done: boolean } | null = null;
  let dead = false;

  function tabFor(page: Page): HTMLElement {
    let tab = tabs.get(page.id);
    if (tab) return tab;
    tab = doc.createElement('div');
    tab.className = 'pg-tab';
    tab.setAttribute('role', 'tab');
    tab.dataset.page = page.id;
    tab.id = `pg-tab-${page.id}`;
    const name = doc.createElement('span');
    name.className = 'pg-name';
    tab.append(name);
    tabs.set(page.id, tab);
    return tab;
  }

  function sync(): void {
    if (dead) return;
    const pages = store.doc.pages;
    const active = store.pageId;
    const sig = pages.map((p) => p.id + '\u0000' + p.name).join('\u0001') + '\u0002' + active + '\u0002' + (rovingId ?? '');
    if (sig === signature) return;
    signature = sig;

    const live = new Set(pages.map((p) => p.id));
    for (const [id, tab] of tabs) {
      if (!live.has(id)) {
        if (editing?.id === id) editing = null;
        tab.remove();
        tabs.delete(id);
      }
    }
    if (rovingId !== null && !live.has(rovingId)) rovingId = null;
    const roving = rovingId ?? active;

    // dropMark is always first; tabs follow it.
    let ref: ChildNode | null = dropMark.nextSibling;
    for (const page of pages) {
      const tab = tabFor(page);
      if (tab !== ref) tablist.insertBefore(tab, ref);
      else ref = ref.nextSibling;
      const isActive = page.id === active;
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
      tab.tabIndex = page.id === roving ? 0 : -1;
      tab.classList.toggle('is-active', isActive);
      const label = tab.firstElementChild as HTMLElement;
      if (editing?.id !== page.id && label.textContent !== page.name) label.textContent = page.name;
      tab.title = page.name;
    }

    const only = pages.length <= 1;
    delBtn.setAttribute('aria-disabled', only ? 'true' : 'false');
    delBtn.classList.toggle('is-disabled', only);
  }

  const unsub = store.subscribe(sync);

  function focusTab(id: PageId): void {
    rovingId = id;
    sync();
    const tab = tabs.get(id);
    if (!tab) return;
    // Roving tabindex has to be current before focus moves.
    for (const [tid, t] of tabs) t.tabIndex = tid === id ? 0 : -1;
    tab.focus();
    tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  // -- rename ------------------------------------------------------------

  function startRename(id: PageId = store.pageId): void {
    const tab = tabs.get(id);
    const page = store.doc.pages.find((p) => p.id === id);
    if (!tab || !page || editing) return;
    const label = tab.firstElementChild as HTMLElement;
    const input = doc.createElement('input');
    input.type = 'text';
    input.className = 'pg-rename';
    input.value = page.name;
    input.setAttribute('aria-label', 'Page name');
    input.maxLength = 80;
    const state = { id, input, done: false };
    editing = state;

    const finish = (commit: boolean): void => {
      if (state.done) return;
      state.done = true;
      const value = input.value;
      editing = null;
      input.removeEventListener('keydown', onKey);
      input.removeEventListener('blur', onBlur);
      input.removeEventListener('pointerdown', stopEv);
      input.remove();
      label.hidden = false;
      if (commit) renamePageOp(store, id, value);
      signature = '';
      sync();
    };
    const onKey = (e: KeyboardEvent): void => {
      // Typing a name must never reach the board's single-key shortcuts.
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
        tab.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
        tab.focus();
      }
    };
    const onBlur = (): void => finish(true);
    const stopEv = (e: Event): void => e.stopPropagation();
    input.addEventListener('keydown', onKey);
    input.addEventListener('blur', onBlur);
    input.addEventListener('pointerdown', stopEv);
    label.hidden = true;
    tab.append(input);
    input.focus();
    input.select();
  }

  // -- keyboard ----------------------------------------------------------

  const onTabKey = (e: KeyboardEvent): void => {
    if (editing) return;
    const tab = (e.target as HTMLElement).closest<HTMLElement>('.pg-tab');
    if (!tab) return;
    const id = tab.dataset.page as PageId;
    const pages = store.doc.pages;
    const at = pages.findIndex((p) => p.id === id);
    const go = (i: number): void => {
      const p = pages[Math.min(Math.max(i, 0), pages.length - 1)];
      if (p) focusTab(p.id);
    };
    let handled = true;
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      movePage(store, id, at + (e.key === 'ArrowLeft' ? -1 : 1));
      focusTab(id);
    } else if (e.key === 'ArrowLeft') go(at - 1);
    else if (e.key === 'ArrowRight') go(at + 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(pages.length - 1);
    else if (e.key === 'Enter' || e.key === ' ') activate(id);
    else if (e.key === 'F2') startRename(id);
    else if (e.key === 'Delete') void removePage(id);
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  tablist.addEventListener('keydown', onTabKey);
  // Leaving the strip hands the tab stop back to the active page.
  const onFocusOut = (e: FocusEvent): void => {
    if (e.relatedTarget instanceof Node && tablist.contains(e.relatedTarget)) return;
    if (rovingId !== null) {
      rovingId = null;
      sync();
    }
  };
  tablist.addEventListener('focusout', onFocusOut);

  const onDblClick = (e: MouseEvent): void => {
    e.stopPropagation();
    const tab = (e.target as HTMLElement).closest<HTMLElement>('.pg-tab');
    if (tab) startRename(tab.dataset.page as PageId);
  };
  tablist.addEventListener('dblclick', onDblClick);

  // -- pointer: activate, or drag to reorder -----------------------------

  let drag: { id: PageId; pointer: number; startX: number; moved: boolean; slot: number } | null = null;

  const midpoints = (): number[] =>
    store.doc.pages.map((p) => {
      const r = tabs.get(p.id)?.getBoundingClientRect();
      return r ? r.left + r.width / 2 : 0;
    });

  function showMark(slot: number): void {
    const pages = store.doc.pages;
    const base = tablist.getBoundingClientRect();
    const ref = tabs.get((pages[Math.min(slot, pages.length - 1)] as Page).id)?.getBoundingClientRect();
    if (!ref) return;
    const x = slot >= pages.length ? ref.right : ref.left;
    dropMark.hidden = false;
    dropMark.style.transform = `translateX(${x - base.left + tablist.scrollLeft}px)`;
  }

  const onPointerDown = (e: PointerEvent): void => {
    e.stopPropagation();
    if (e.button !== 0 || editing) return;
    const tab = (e.target as HTMLElement).closest<HTMLElement>('.pg-tab');
    if (!tab) return;
    drag = { id: tab.dataset.page as PageId, pointer: e.pointerId, startX: e.clientX, moved: false, slot: 0 };
    try {
      tab.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointer ids */
    }
  };
  const onPointerMove = (e: PointerEvent): void => {
    e.stopPropagation();
    if (!drag || e.pointerId !== drag.pointer) return;
    if (!drag.moved && Math.abs(e.clientX - drag.startX) < DRAG_THRESHOLD) return;
    if (!drag.moved) {
      drag.moved = true;
      tabs.get(drag.id)?.classList.add('is-dragging');
      tablist.classList.add('is-reordering');
    }
    drag.slot = dropSlotFromX(midpoints(), e.clientX);
    showMark(drag.slot);
  };
  const endDrag = (e: PointerEvent, commit: boolean): void => {
    e.stopPropagation();
    if (!drag || e.pointerId !== drag.pointer) return;
    const d = drag;
    drag = null;
    const tab = tabs.get(d.id);
    try {
      tab?.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    tab?.classList.remove('is-dragging');
    tablist.classList.remove('is-reordering');
    dropMark.hidden = true;
    if (!commit) return;
    if (d.moved) {
      const from = store.doc.pages.findIndex((p) => p.id === d.id);
      movePage(store, d.id, slotToIndex(from, d.slot));
    } else {
      activate(d.id);
    }
  };
  const onPointerUp = (e: PointerEvent): void => endDrag(e, true);
  const onPointerCancel = (e: PointerEvent): void => endDrag(e, false);
  const stop = (e: Event): void => e.stopPropagation();

  tablist.addEventListener('pointerdown', onPointerDown);
  tablist.addEventListener('pointermove', onPointerMove);
  tablist.addEventListener('pointerup', onPointerUp);
  tablist.addEventListener('pointercancel', onPointerCancel);
  root.addEventListener('pointerdown', stop);
  root.addEventListener('wheel', stop);
  root.addEventListener('contextmenu', stop);

  sync();

  return {
    el: root,
    rename: startRename,
    destroy() {
      if (dead) return;
      dead = true;
      unsub();
      editing?.input.remove();
      editing = null;
      tablist.removeEventListener('keydown', onTabKey);
      tablist.removeEventListener('dblclick', onDblClick);
      tablist.removeEventListener('pointerdown', onPointerDown);
      tablist.removeEventListener('pointermove', onPointerMove);
      tablist.removeEventListener('pointerup', onPointerUp);
      tablist.removeEventListener('pointercancel', onPointerCancel);
      root.removeEventListener('pointerdown', stop);
      root.removeEventListener('wheel', stop);
      root.removeEventListener('contextmenu', stop);
      for (const off of offs) off();
      tablist.removeEventListener('focusout', onFocusOut);
      tabs.clear();
      root.remove();
    },
  };
}
