/**
 * Board gallery: the first screen the user sees.
 *
 * Layers, kept separate on purpose:
 *  - Pure logic (exported, unit-tested): search filtering, sorting, relative
 *    time, error wording, and the board templates (functions returning a Doc).
 *  - mountLibrary(): builds the DOM once and updates it in place. Searching
 *    toggles `hidden` on the existing cards; it never rebuilds the grid.
 *
 * The data layer is the BoardFs interface and nothing else. Every call can
 * reject, so every call goes through `guarded()` (per-card actions) or the
 * refresh path (list loading). Nothing here leaves an unhandled rejection or a
 * spinner that never stops.
 *
 * Purge is irreversible. The only path to fs.purge() is the confirmation
 * dialog, which names the board and defaults focus to Cancel.
 */

import type {
  ArrowShape,
  BackgroundStyle,
  BoardId,
  BoardMeta,
  Doc,
  FrameShape,
  GeoKind,
  GeoShape,
  NoteShape,
  Shape,
  ShapeId,
  ShapeStyle,
  TextProps,
  TextShape,
} from '@/core/types';
import { createEmptyDoc } from '@/core/store';
import { createShapeId, indexBetween } from '@/core/ids';
import { BoardFsError } from '@/io/fs';
import type { BoardFs, BoardFsErrorKind } from '@/io/fs';
import './library.css';

// ---------------------------------------------------------------------------
// Pure helpers: search, sort, time
// ---------------------------------------------------------------------------

export type SortKey = 'modified' | 'created' | 'title';

export const SORT_LABELS: Record<SortKey, string> = {
  modified: 'Last modified',
  created: 'Date created',
  title: 'Title (A to Z)',
};

/**
 * Case-insensitive search over title and tags. The query is split on
 * whitespace and EVERY term must match (so "design review" narrows). A term
 * starting with `#` matches tags only. An empty query matches everything.
 */
export function boardMatches(board: BoardMeta, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length > 0);
  if (terms.length === 0) return true;
  const title = board.title.toLowerCase();
  const tags = board.tags.map((t) => t.toLowerCase());
  return terms.every((term) => {
    if (term.startsWith('#')) {
      const wanted = term.slice(1);
      return wanted.length === 0 ? tags.length > 0 : tags.some((t) => t.includes(wanted));
    }
    return title.includes(term) || tags.some((t) => t.includes(term));
  });
}

export function filterBoards(
  boards: readonly BoardMeta[],
  query: string,
  favouritesOnly = false,
): BoardMeta[] {
  return boards.filter((b) => (!favouritesOnly || b.favourite) && boardMatches(b, query));
}

/** New array; never mutates the input. Ties fall back to title then id so order is stable. */
export function sortBoards(boards: readonly BoardMeta[], key: SortKey): BoardMeta[] {
  const byTitle = (a: BoardMeta, b: BoardMeta): number =>
    a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
  const tie = (a: BoardMeta, b: BoardMeta): number => byTitle(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const out = [...boards];
  switch (key) {
    case 'modified':
      return out.sort((a, b) => b.modifiedAt - a.modifiedAt || tie(a, b));
    case 'created':
      return out.sort((a, b) => b.createdAt - a.createdAt || tie(a, b));
    case 'title':
      return out.sort(tie);
  }
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

/** "2 hours ago". `now` is injected so tests (and a ticking view) control the clock. */
export function formatRelativeTime(then: number, now: number): string {
  if (!Number.isFinite(then) || !Number.isFinite(now)) return '';
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 60) return 'just now'; // includes small negative skew
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return plural(hours, 'hour');
  const days = Math.floor(hours / 24);
  if (days === 1) return 'yesterday';
  if (days < 7) return plural(days, 'day');
  if (days < 30) return plural(Math.floor(days / 7), 'week');
  if (days < 365) return plural(Math.floor(days / 30), 'month');
  return plural(Math.floor(days / 365), 'year');
}

// ---------------------------------------------------------------------------
// Error wording
// ---------------------------------------------------------------------------

export interface ErrorDescription {
  kind: BoardFsErrorKind;
  title: string;
  detail: string;
}

function kindOf(err: unknown): BoardFsErrorKind {
  return err instanceof BoardFsError ? err.kind : 'unknown';
}

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : 'Unknown error';
}

/** Library-level failure (the list could not be read at all): what happened and what to do. */
export function describeFsError(err: unknown, location: string): ErrorDescription {
  const kind = kindOf(err);
  const where = location ? `"${location}"` : 'the library folder';
  switch (kind) {
    case 'permission':
      return {
        kind,
        title: "Slate isn't allowed to open your library",
        detail: `Access to ${where} was denied. Check that the folder isn't read-only and that no sync or antivirus tool is locking it, then try again. You can also choose a different library folder in Settings.`,
      };
    case 'not-found':
      return {
        kind,
        title: "Your library folder wasn't found",
        detail: `Nothing exists at ${where}. It may have been moved, renamed or deleted. Try again to recreate it, or choose a different folder in Settings.`,
      };
    case 'corrupt':
      return {
        kind,
        title: 'Your library index is damaged',
        detail: `The index in ${where} could not be read. Your board files are probably intact. Try again; if it keeps failing, restore the index from a backup.`,
      };
    case 'disk-full':
      return {
        kind,
        title: 'Your disk is full',
        detail: `Slate could not read or prepare ${where} because the disk has no space left. Free up some space, then try again.`,
      };
    case 'unsupported':
      return {
        kind,
        title: "This environment can't store boards",
        detail: `Storage for ${where} is unavailable here (for example a private browsing window). Open Slate in a normal window or the desktop app.`,
      };
    case 'conflict':
      return {
        kind,
        title: 'Your library changed underneath Slate',
        detail: `Another window or a sync tool modified ${where} at the same time. Try again to reload it.`,
      };
    default:
      return {
        kind: 'unknown',
        title: 'Something went wrong reading your library',
        detail: `${messageOf(err)}. Try again; if it keeps happening, check ${where}.`,
      };
  }
}

/** A single failed action on a board ("Couldn't rename: permission denied."). */
export function describeActionError(err: unknown, action: string): string {
  switch (kindOf(err)) {
    case 'permission':
      return `Couldn't ${action}: permission denied. The file may be read-only or locked by another program.`;
    case 'not-found':
      return `Couldn't ${action}: this board no longer exists. Refresh the list.`;
    case 'conflict':
      return `Couldn't ${action}: the board changed elsewhere. Refresh and try again.`;
    case 'disk-full':
      return `Couldn't ${action}: the disk is full.`;
    case 'corrupt':
      return `Couldn't ${action}: the board file is damaged.`;
    case 'unsupported':
      return `Couldn't ${action}: not supported here.`;
    default:
      return `Couldn't ${action}: ${messageOf(err)}`;
  }
}

// ---------------------------------------------------------------------------
// Templates: pure functions returning a Doc
// ---------------------------------------------------------------------------

export type TemplateId = 'blank' | 'dots' | 'kanban' | 'matrix' | 'flowchart' | 'mindmap';

export interface BoardTemplate {
  id: TemplateId;
  label: string;
  description: string;
  /** Default title for a board created from this template. */
  defaultTitle: string;
  /** Always returns a fresh Doc with fresh ids. */
  build(title?: string): Doc;
}

function textProps(text: string, over: Partial<TextProps> = {}): TextProps {
  return {
    text,
    font: 'sans',
    fontSize: 18,
    bold: false,
    italic: false,
    align: 'center',
    valign: 'middle',
    color: 't:ink',
    ...over,
  };
}

function shapeStyle(fill: ShapeStyle['fill'], fillStyle: ShapeStyle['fillStyle'] = 'semi'): ShapeStyle {
  return { stroke: 't:ink', fill, fillStyle, strokeWidth: 'm', dash: 'solid', sketchiness: 0 };
}

/** Accumulates shapes with strictly increasing z-order indices. */
class Scene {
  readonly shapes: Record<ShapeId, Shape> = {};
  private last: string | null = null;

  private base(x: number, y: number, w: number, h: number, parent: ShapeId | null) {
    const index = indexBetween(this.last, null);
    this.last = index;
    return {
      id: createShapeId(),
      parent,
      index,
      x,
      y,
      w,
      h,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
    };
  }

  frame(name: string, x: number, y: number, w: number, h: number): FrameShape {
    const s: FrameShape = {
      ...this.base(x, y, w, h, null),
      type: 'frame',
      name,
      background: null,
      fill: 't:surface',
      tidy: 'none',
      liveTidy: false,
      innerCamera: null,
    };
    this.shapes[s.id] = s;
    return s;
  }

  note(text: string, x: number, y: number, parent: ShapeId | null, fill: NoteShape['fill']): NoteShape {
    const s: NoteShape = {
      ...this.base(x, y, 160, 160, parent),
      type: 'note',
      props: textProps(text, { align: 'left', valign: 'top', fontSize: 20, font: 'hand' }),
      fill,
    };
    this.shapes[s.id] = s;
    return s;
  }

  geo(
    geo: GeoKind,
    label: string,
    x: number,
    y: number,
    w: number,
    h: number,
    fill: ShapeStyle['fill'],
    fontSize = 20,
  ): GeoShape {
    const s: GeoShape = {
      ...this.base(x, y, w, h, null),
      type: 'geo',
      geo,
      style: shapeStyle(fill),
      label: textProps(label, { fontSize }),
    };
    this.shapes[s.id] = s;
    return s;
  }

  text(text: string, x: number, y: number, w: number, fontSize = 20): TextShape {
    const s: TextShape = {
      ...this.base(x, y, w, fontSize * 1.4, null),
      type: 'text',
      props: textProps(text, { align: 'center', valign: 'top', fontSize, color: 't:inkMuted' }),
      autoWidth: false,
    };
    this.shapes[s.id] = s;
    return s;
  }

  /** An arrow bound to the centre-edges of two shapes; routing is recomputed by the arrow tool. */
  arrow(from: Shape, to: Shape, fromAnchor: { x: number; y: number }, toAnchor: { x: number; y: number }): ArrowShape {
    const sx = from.x + from.w * fromAnchor.x;
    const sy = from.y + from.h * fromAnchor.y;
    const ex = to.x + to.w * toAnchor.x;
    const ey = to.y + to.h * toAnchor.y;
    const s: ArrowShape = {
      ...this.base(Math.min(sx, ex), Math.min(sy, ey), Math.abs(ex - sx), Math.abs(ey - sy), null),
      type: 'arrow',
      start: { kind: 'bound', shape: from.id, anchor: fromAnchor, auto: true },
      end: { kind: 'bound', shape: to.id, anchor: toAnchor, auto: true },
      routing: 'straight',
      startHead: 'none',
      endHead: 'arrow',
      style: shapeStyle('t:transparent', 'none'),
      label: textProps('', { fontSize: 16 }),
    };
    this.shapes[s.id] = s;
    return s;
  }
}

function docFrom(
  title: string,
  scene: Scene | null,
  background: BackgroundStyle,
  centre: { x: number; y: number } = { x: 0, y: 0 },
): Doc {
  const doc = createEmptyDoc(title);
  const page = doc.pages[0];
  if (page) {
    page.background = background;
    if (scene) page.shapes = scene.shapes;
    page.camera = { cx: centre.x, cy: centre.y, mantissa: 1, decade: 0 };
  }
  return doc;
}

function kanbanDoc(title: string): Doc {
  const s = new Scene();
  const colW = 360;
  const gap = 40;
  const names = ['To do', 'Doing', 'Done'];
  const frames = names.map((name, i) => s.frame(name, i * (colW + gap), 0, colW, 520));
  const first = frames[0];
  if (first) s.note('First task', first.x + 20, first.y + 60, first.id, 't:accent8');
  return docFrom(title, s, { kind: 'dots', step: 20, contrast: 0.4 }, { x: (3 * colW + 2 * gap) / 2, y: 260 });
}

function matrixDoc(title: string): Doc {
  const s = new Scene();
  const w = 380;
  const h = 280;
  const gap = 20;
  s.geo('rect', 'Do now', 0, 0, w, h, 't:accent6');
  s.geo('rect', 'Plan', w + gap, 0, w, h, 't:accent1');
  s.geo('rect', 'Delegate', 0, h + gap, w, h, 't:accent8');
  s.geo('rect', 'Drop', w + gap, h + gap, w, h, 't:accent11');
  s.text('Urgent  →', 0, 2 * h + gap + 16, 2 * w + gap);
  s.text('↑  Important', -170, h - 12, 150);
  return docFrom(title, s, { kind: 'none', step: 20, contrast: 0.5 }, { x: w + gap / 2, y: h + gap / 2 });
}

function flowchartDoc(title: string): Doc {
  const s = new Scene();
  const cx = 0;
  const start = s.geo('ellipse', 'Start', cx - 80, 0, 160, 80, 't:accent3');
  const step = s.geo('rect', 'Step', cx - 90, 140, 180, 90, 't:accent1');
  const decision = s.geo('diamond', 'Decision?', cx - 110, 290, 220, 140, 't:accent8');
  const yes = s.geo('rect', 'Yes: next step', cx - 90, 500, 180, 90, 't:accent1');
  const no = s.geo('rect', 'No: other path', cx + 250, 315, 180, 90, 't:accent5');
  const end = s.geo('ellipse', 'End', cx - 80, 660, 160, 80, 't:accent6');
  const bottom = { x: 0.5, y: 1 };
  const top = { x: 0.5, y: 0 };
  s.arrow(start, step, bottom, top);
  s.arrow(step, decision, bottom, top);
  s.arrow(decision, yes, bottom, top);
  s.arrow(decision, no, { x: 1, y: 0.5 }, { x: 0, y: 0.5 });
  s.arrow(yes, end, bottom, top);
  return docFrom(title, s, { kind: 'dots', step: 20, contrast: 0.4 }, { x: 100, y: 370 });
}

function mindmapDoc(title: string): Doc {
  const s = new Scene();
  const centre = s.geo('ellipse', 'Central idea', -130, -60, 260, 120, 't:accent4', 24);
  const branches = ['Idea', 'Idea', 'Idea', 'Idea', 'Idea'];
  const radius = 320;
  branches.forEach((label, i) => {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / branches.length;
    const bx = Math.cos(angle) * radius;
    const by = Math.sin(angle) * radius;
    const node = s.geo('ellipse', label, bx - 80, by - 40, 160, 80, 't:accent2');
    const dx = bx;
    const dy = by;
    const horizontal = Math.abs(dx) > Math.abs(dy);
    const from = horizontal ? { x: dx > 0 ? 1 : 0, y: 0.5 } : { x: 0.5, y: dy > 0 ? 1 : 0 };
    const to = horizontal ? { x: dx > 0 ? 0 : 1, y: 0.5 } : { x: 0.5, y: dy > 0 ? 0 : 1 };
    s.arrow(centre, node, from, to);
  });
  return docFrom(title, s, { kind: 'none', step: 20, contrast: 0.5 });
}

export const TEMPLATES: readonly BoardTemplate[] = [
  {
    id: 'blank',
    label: 'Blank',
    description: 'An empty canvas.',
    defaultTitle: 'Untitled board',
    build: (title = 'Untitled board') => docFrom(title, null, { kind: 'none', step: 20, contrast: 0.5 }),
  },
  {
    id: 'dots',
    label: 'Dot grid',
    description: 'An empty canvas with a dot grid to line things up.',
    defaultTitle: 'Dot grid board',
    build: (title = 'Dot grid board') => docFrom(title, null, { kind: 'dots', step: 20, contrast: 0.5 }),
  },
  {
    id: 'kanban',
    label: 'Kanban',
    description: 'Three labelled columns: To do, Doing, Done.',
    defaultTitle: 'Kanban board',
    build: (title = 'Kanban board') => kanbanDoc(title),
  },
  {
    id: 'matrix',
    label: '2x2 matrix',
    description: 'Four quadrants for prioritising.',
    defaultTitle: 'Priority matrix',
    build: (title = 'Priority matrix') => matrixDoc(title),
  },
  {
    id: 'flowchart',
    label: 'Flowchart',
    description: 'Start, step, decision and end, already connected.',
    defaultTitle: 'Flowchart',
    build: (title = 'Flowchart') => flowchartDoc(title),
  },
  {
    id: 'mindmap',
    label: 'Mind map',
    description: 'A central idea with five branches.',
    defaultTitle: 'Mind map',
    build: (title = 'Mind map') => mindmapDoc(title),
  },
];

export function getTemplate(id: string): BoardTemplate {
  return TEMPLATES.find((t) => t.id === id) ?? (TEMPLATES[0] as BoardTemplate);
}

export function buildTemplate(id: TemplateId, title?: string): Doc {
  return getTemplate(id).build(title);
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(cls: string, text: string, label?: string): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  if (label) b.setAttribute('aria-label', label);
  return b;
}

function revokeUrl(url: string | null): void {
  if (url && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* nothing useful to do */
    }
  }
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

export interface LibraryOptions {
  onOpen(id: BoardId): void;
  onError?(e: unknown): void;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
}

export interface LibraryHandle {
  /** Re-read the library. Never rejects. */
  refresh(): Promise<void>;
  /** Resolves when the first load has settled. */
  ready: Promise<void>;
  destroy(): void;
}

type View = 'boards' | 'trash';
type Pane = 'loading' | 'error' | 'empty' | 'grid';

interface Card {
  id: BoardId;
  mode: View;
  meta: BoardMeta;
  el: HTMLLIElement;
  focusEl: HTMLElement;
  tabbables: HTMLElement[];
  thumbBox: HTMLElement;
  img: HTMLImageElement;
  titleEl: HTMLElement;
  timeEl: HTMLTimeElement;
  tagsEl: HTMLElement;
  fav: HTMLButtonElement | null;
  errEl: HTMLElement;
  busy: boolean;
  renaming: boolean;
  destroyed: boolean;
  thumbState: 'idle' | 'queued' | 'loading' | 'done';
  thumbGen: number;
  thumbKey: string;
  objectUrl: string | null;
  tagsKey: string;
}

const THUMB_CONCURRENCY = 6;
const NOTICE_MS = 8000;
const TICK_MS = 60_000;

export function mountLibrary(host: HTMLElement, fs: BoardFs, opts: LibraryOptions): LibraryHandle {
  const now = opts.now ?? (() => Date.now());

  // -- state ---------------------------------------------------------------
  let destroyed = false;
  let view: View = 'boards';
  let sort: SortKey = 'modified';
  let query = '';
  let favOnly = false;
  let boards: BoardMeta[] = [];
  let trashed: BoardMeta[] = [];
  let trashCount: number | null = null;
  let trashErr: unknown = null;
  let loadedOnce = false;
  let loadErr: unknown = null;
  let loadSeq = 0;
  let creating = false;
  let roving: Card | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  const cards = new Map<BoardId, Card>();
  const cardByEl = new Map<Element, Card>();
  const thumbQueue: Card[] = [];
  let thumbActive = 0;

  const report = (e: unknown): void => {
    try {
      opts.onError?.(e);
    } catch {
      /* a throwing host callback must not break the view */
    }
  };

  const location = (): string => {
    try {
      return fs.describe();
    } catch {
      return '';
    }
  };

  // -- skeleton DOM (built once) --------------------------------------------
  const root = el('section', 'lib');
  root.setAttribute('aria-label', 'Board library');

  const header = el('header', 'lib-header');
  const heading = el('h1', 'lib-heading', 'Boards');

  const tabs = el('div', 'lib-tabs');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Library view');
  const tabBoards = button('lib-tab', 'Boards');
  const tabTrash = button('lib-tab', 'Trash');
  tabs.append(tabBoards, tabTrash);

  const search = el('input', 'lib-search');
  search.type = 'search';
  search.placeholder = 'Search title or #tag';
  search.setAttribute('aria-label', 'Search boards by title or tag');
  search.autocomplete = 'off';
  search.spellcheck = false;

  const sortSel = el('select', 'lib-select');
  sortSel.setAttribute('aria-label', 'Sort boards');
  for (const key of Object.keys(SORT_LABELS) as SortKey[]) {
    const o = el('option', undefined, SORT_LABELS[key]);
    o.value = key;
    sortSel.append(o);
  }

  const favBtn = button('lib-btn lib-fav-filter', 'Favourites');
  favBtn.setAttribute('aria-pressed', 'false');

  const newGroup = el('div', 'lib-new');
  const tplSel = el('select', 'lib-select');
  tplSel.setAttribute('aria-label', 'Template for new board');
  for (const t of TEMPLATES) {
    const o = el('option', undefined, t.label);
    o.value = t.id;
    o.title = t.description;
    tplSel.append(o);
  }
  const newBtn = button('lib-btn lib-primary', 'New board');
  newGroup.append(tplSel, newBtn);

  header.append(heading, tabs, search, sortSel, favBtn, newGroup);

  const notice = el('div', 'lib-notice');
  notice.hidden = true;
  const noticeText = el('span', 'lib-notice-text');
  noticeText.setAttribute('role', 'status');
  const noticeAction = button('lib-link', '');
  noticeAction.hidden = true;
  const noticeClose = button('lib-link', 'Dismiss');
  notice.append(noticeText, noticeAction, noticeClose);

  const count = el('p', 'lib-count');
  count.setAttribute('aria-live', 'polite');

  const body = el('div', 'lib-body');

  const skeleton = el('div', 'lib-skeleton');
  skeleton.setAttribute('role', 'status');
  skeleton.setAttribute('aria-label', 'Loading boards');
  for (let i = 0; i < 8; i++) {
    const s = el('div', 'lib-skel-card');
    s.append(el('div', 'lib-skel-thumb'), el('div', 'lib-skel-line'), el('div', 'lib-skel-line lib-skel-short'));
    skeleton.append(s);
  }

  const errorPane = el('div', 'lib-state lib-error');
  errorPane.setAttribute('role', 'alert');
  const errorTitle = el('h2', 'lib-state-title');
  const errorDetail = el('p', 'lib-state-text');
  const errorPath = el('p', 'lib-state-path');
  const errorRetry = button('lib-btn lib-primary', 'Try again');
  errorPane.append(errorTitle, errorDetail, errorPath, errorRetry);

  const emptyPane = el('div', 'lib-state lib-empty');
  const emptyTitle = el('h2', 'lib-state-title');
  const emptyText = el('p', 'lib-state-text');
  const emptyAction = button('lib-btn lib-primary', '');
  emptyPane.append(emptyTitle, emptyText, emptyAction);

  const grid = el('ul', 'lib-grid');
  grid.setAttribute('role', 'list');

  body.append(skeleton, errorPane, emptyPane, grid);

  // Confirmation dialog for the one irreversible action. Built once.
  const dlgBackdrop = el('div', 'lib-dialog-backdrop');
  dlgBackdrop.hidden = true;
  const dlg = el('div', 'lib-dialog');
  dlg.setAttribute('role', 'alertdialog');
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-labelledby', 'lib-dlg-title');
  dlg.setAttribute('aria-describedby', 'lib-dlg-text');
  const dlgTitle = el('h2', 'lib-dialog-title');
  dlgTitle.id = 'lib-dlg-title';
  const dlgText = el('p', 'lib-dialog-text');
  dlgText.id = 'lib-dlg-text';
  const dlgActions = el('div', 'lib-dialog-actions');
  const dlgCancel = button('lib-btn', 'Cancel');
  const dlgConfirm = button('lib-btn lib-danger', 'Delete forever');
  dlgActions.append(dlgCancel, dlgConfirm);

  // Name field, used when the dialog is asking for a board name rather than
  // confirming a deletion. Hidden in confirm mode.
  const dlgField = el('div', 'lib-dialog-field');
  dlgField.hidden = true;
  const dlgInput = document.createElement('input');
  dlgInput.type = 'text';
  dlgInput.className = 'lib-dialog-input';
  dlgInput.id = 'lib-dlg-input';
  dlgInput.maxLength = 80;
  dlgInput.autocomplete = 'off';
  dlgInput.spellcheck = false;
  const dlgLabel = el('label', 'lib-dialog-label', 'Board name');
  dlgLabel.setAttribute('for', dlgInput.id);
  const dlgHint = el('p', 'lib-dialog-hint');
  dlgField.append(dlgLabel, dlgInput, dlgHint);

  dlg.append(dlgTitle, dlgText, dlgField, dlgActions);
  dlgBackdrop.append(dlg);

  root.append(header, notice, count, body, dlgBackdrop);
  host.append(root);

  // -- thumbnails -------------------------------------------------------------
  const io: IntersectionObserver | null =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              if (!e.isIntersecting) continue;
              const c = cardByEl.get(e.target);
              if (c) requestThumb(c);
            }
          },
          { root: body, rootMargin: '300px 0px' },
        )
      : null;

  function requestThumb(c: Card): void {
    if (c.destroyed || c.thumbState !== 'idle') return;
    c.thumbState = 'queued';
    thumbQueue.push(c);
    pumpThumbs();
  }

  function pumpThumbs(): void {
    while (!destroyed && thumbActive < THUMB_CONCURRENCY && thumbQueue.length > 0) {
      const c = thumbQueue.shift() as Card;
      if (c.destroyed || c.thumbState !== 'queued') continue;
      thumbActive += 1;
      void loadThumb(c).finally(() => {
        thumbActive -= 1;
        pumpThumbs();
      });
    }
  }

  async function loadThumb(c: Card): Promise<void> {
    c.thumbState = 'loading';
    c.thumbBox.classList.add('is-loading');
    const gen = c.thumbGen;
    let url: string | null = null;
    try {
      url = await fs.thumbUrl(c.id);
    } catch {
      url = null; // a missing thumbnail is cosmetic; the placeholder stays
    }
    if (c.destroyed || destroyed || gen !== c.thumbGen) {
      revokeUrl(url);
      return;
    }
    c.thumbBox.classList.remove('is-loading');
    c.thumbState = 'done';
    if (!url) return;
    c.objectUrl = url;
    c.img.onload = () => c.thumbBox.classList.add('is-loaded');
    c.img.onerror = () => {
      c.thumbBox.classList.remove('is-loaded');
      c.img.removeAttribute('src');
      revokeUrl(c.objectUrl);
      c.objectUrl = null;
    };
    c.img.src = url;
  }

  function resetThumb(c: Card): void {
    c.thumbGen += 1;
    revokeUrl(c.objectUrl);
    c.objectUrl = null;
    c.img.removeAttribute('src');
    c.thumbBox.classList.remove('is-loaded', 'is-loading');
    c.thumbState = 'idle';
  }

  // -- cards -------------------------------------------------------------------
  function createCard(meta: BoardMeta, mode: View): Card {
    const li = el('li', 'lib-card');
    li.dataset.id = meta.id;

    const thumbBox = el('div', 'lib-thumb');
    thumbBox.append(el('span', 'lib-thumb-ph'));
    const img = el('img', 'lib-thumb-img');
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    thumbBox.append(img);

    let openEl: HTMLElement;
    if (mode === 'boards') {
      const b = button('lib-open', '');
      b.append(thumbBox);
      openEl = b;
    } else {
      openEl = el('div', 'lib-open lib-open-static');
      openEl.append(thumbBox);
    }

    const info = el('div', 'lib-info');
    const titleEl = el('span', 'lib-title');
    const timeEl = el('time', 'lib-time');
    const tagsEl = el('div', 'lib-tags');
    info.append(titleEl, timeEl, tagsEl);

    const errEl = el('p', 'lib-card-error');
    errEl.setAttribute('role', 'alert');
    errEl.hidden = true;

    const actions = el('div', 'lib-actions');
    const tabbables: HTMLElement[] = [];
    let fav: HTMLButtonElement | null = null;
    let focusEl: HTMLElement = openEl;

    const card: Card = {
      id: meta.id,
      mode,
      meta,
      el: li,
      focusEl,
      tabbables,
      thumbBox,
      img,
      titleEl,
      timeEl,
      tagsEl,
      fav,
      errEl,
      busy: false,
      renaming: false,
      destroyed: false,
      thumbState: 'idle',
      thumbGen: 0,
      thumbKey: '',
      objectUrl: null,
      tagsKey: '\u0000',
    };

    if (mode === 'boards') {
      tabbables.push(openEl as HTMLButtonElement);
      openEl.addEventListener('click', () => {
        if (!card.busy) opts.onOpen(card.id);
      });
      card.fav = fav = button('lib-star', '☆');
      fav.addEventListener('click', () => void toggleFavourite(card));
      const rename = button('lib-act', 'Rename');
      rename.addEventListener('click', () => startRename(card));
      const dup = button('lib-act', 'Duplicate');
      dup.addEventListener('click', () => void duplicate(card));
      const del = button('lib-act lib-act-danger', 'Trash');
      del.addEventListener('click', () => void trashBoard(card));
      actions.append(rename, dup, del);
      thumbBox.append(fav);
      tabbables.push(fav, rename, dup, del);
      card.titleEl.addEventListener('dblclick', () => startRename(card));
      (rename as HTMLElement).dataset.act = 'rename';
      (dup as HTMLElement).dataset.act = 'duplicate';
      (del as HTMLElement).dataset.act = 'trash';
    } else {
      const restore = button('lib-act', 'Restore');
      restore.dataset.act = 'restore';
      restore.addEventListener('click', () => void restoreBoard(card));
      const purge = button('lib-act lib-act-danger', 'Delete forever');
      purge.dataset.act = 'purge';
      purge.addEventListener('click', () => askPurge(card));
      actions.append(restore, purge);
      tabbables.push(restore, purge);
      focusEl = restore;
      card.focusEl = restore;
    }

    li.append(openEl, info, actions, errEl);
    for (const t of tabbables) t.tabIndex = -1;

    cards.set(meta.id, card);
    cardByEl.set(li, card);
    li.addEventListener('focusin', () => setRoving(card));
    io?.observe(li);
    if (!io) requestThumb(card);
    updateCard(card, meta);
    return card;
  }

  function updateCard(c: Card, meta: BoardMeta): void {
    c.meta = meta;
    if (!c.renaming) c.titleEl.textContent = meta.title;
    c.titleEl.title = meta.title;
    if (c.mode === 'boards') {
      c.focusEl.setAttribute('aria-label', `Open ${meta.title}`);
      if (c.fav) {
        c.fav.textContent = meta.favourite ? '★' : '☆';
        c.fav.setAttribute('aria-pressed', String(meta.favourite));
        c.fav.setAttribute('aria-label', `Favourite ${meta.title}`);
        c.fav.classList.toggle('is-on', meta.favourite);
      }
      c.el.querySelector('[data-act="rename"]')?.setAttribute('aria-label', `Rename ${meta.title}`);
      c.el.querySelector('[data-act="duplicate"]')?.setAttribute('aria-label', `Duplicate ${meta.title}`);
      c.el.querySelector('[data-act="trash"]')?.setAttribute('aria-label', `Move ${meta.title} to trash`);
    } else {
      c.el.querySelector('[data-act="restore"]')?.setAttribute('aria-label', `Restore ${meta.title}`);
      c.el.querySelector('[data-act="purge"]')?.setAttribute('aria-label', `Permanently delete ${meta.title}`);
    }
    updateTime(c);

    const tagsKey = meta.tags.join('\u0001');
    if (tagsKey !== c.tagsKey) {
      c.tagsKey = tagsKey;
      c.tagsEl.replaceChildren();
      const shown = meta.tags.slice(0, 3);
      for (const t of shown) c.tagsEl.append(el('span', 'lib-tag', t));
      if (meta.tags.length > shown.length) {
        const more = el('span', 'lib-tag lib-tag-more', `+${meta.tags.length - shown.length}`);
        more.title = meta.tags.slice(3).join(', ');
        c.tagsEl.append(more);
      }
    }

    const key = `${meta.thumb ?? ''}|${meta.modifiedAt}`;
    if (key !== c.thumbKey) {
      const first = c.thumbKey === '';
      c.thumbKey = key;
      if (!first) {
        resetThumb(c);
        if (visibleInViewport(c)) requestThumb(c);
      }
    }
  }

  /** Without IntersectionObserver every card is eligible; with it, the observer re-fires on reset. */
  function visibleInViewport(c: Card): boolean {
    if (!io) return true;
    // Re-observing triggers a fresh callback with the current intersection state.
    io.unobserve(c.el);
    io.observe(c.el);
    return false;
  }

  function updateTime(c: Card): void {
    const useCreated = sort === 'created';
    const at = useCreated ? c.meta.createdAt : c.meta.modifiedAt;
    const rel = formatRelativeTime(at, now());
    c.timeEl.textContent = rel === '' ? '' : useCreated ? `Created ${rel}` : rel;
    if (Number.isFinite(at)) {
      c.timeEl.setAttribute('datetime', new Date(at).toISOString());
      c.timeEl.title = new Date(at).toLocaleString();
    }
  }

  function destroyCard(c: Card): void {
    c.destroyed = true;
    io?.unobserve(c.el);
    const qi = thumbQueue.indexOf(c);
    if (qi >= 0) thumbQueue.splice(qi, 1);
    c.img.onload = null;
    c.img.onerror = null;
    c.img.removeAttribute('src');
    revokeUrl(c.objectUrl);
    c.objectUrl = null;
    cards.delete(c.id);
    cardByEl.delete(c.el);
    if (roving === c) roving = null;
    c.el.remove();
  }

  function destroyAllCards(): void {
    for (const c of [...cards.values()]) destroyCard(c);
  }

  function orderedCards(): Card[] {
    const out: Card[] = [];
    for (const li of Array.from(grid.children)) {
      const c = cardByEl.get(li);
      if (c) out.push(c);
    }
    return out;
  }

  function visibleCards(): Card[] {
    return orderedCards().filter((c) => !c.el.hidden);
  }

  function setRoving(c: Card | null): void {
    if (roving === c) return;
    if (roving) for (const t of roving.tabbables) t.tabIndex = -1;
    roving = c;
    if (c) for (const t of c.tabbables) t.tabIndex = 0;
  }

  function ensureRoving(): void {
    const vis = visibleCards();
    if (roving && vis.includes(roving)) return;
    if (roving) for (const t of roving.tabbables) t.tabIndex = -1;
    roving = null;
    setRoving(vis[0] ?? null);
  }

  // -- rendering ----------------------------------------------------------------
  const current = (): BoardMeta[] => (view === 'boards' ? boards : trashed);

  function showPane(p: Pane): void {
    skeleton.hidden = p !== 'loading';
    errorPane.hidden = p !== 'error';
    emptyPane.hidden = p !== 'empty';
    grid.hidden = p !== 'grid';
    body.setAttribute('aria-busy', String(p === 'loading'));
    root.dataset.pane = p;
  }

  function updateChrome(): void {
    const inBoards = view === 'boards';
    tabBoards.setAttribute('aria-pressed', String(inBoards));
    tabTrash.setAttribute('aria-pressed', String(!inBoards));
    tabTrash.textContent = trashCount === null ? 'Trash' : `Trash (${trashCount})`;
    heading.textContent = inBoards ? 'Boards' : 'Trash';
    favBtn.hidden = !inBoards;
    newGroup.hidden = !inBoards;
    const fatal = loadErr !== null && !loadedOnce;
    newBtn.disabled = creating || fatal;
    newBtn.textContent = creating ? 'Creating…' : 'New board';
    tplSel.disabled = creating || fatal;
    search.disabled = fatal;
    sortSel.disabled = fatal;
    favBtn.setAttribute('aria-pressed', String(favOnly));
    favBtn.classList.toggle('is-on', favOnly);
    root.dataset.view = view;
  }

  function setEmpty(title: string, text: string, action?: { label: string; run(): void }): void {
    emptyTitle.textContent = title;
    emptyText.textContent = text;
    emptyAction.hidden = !action;
    if (action) {
      emptyAction.textContent = action.label;
      emptyAction.onclick = action.run;
    }
  }

  /** Create missing cards, drop vanished ones, and put the rest in sort order. In place. */
  function reconcile(): void {
    const items = sortBoards(current(), sort);
    const wanted = new Set(items.map((m) => m.id));
    for (const c of [...cards.values()]) if (!wanted.has(c.id) || c.mode !== view) destroyCard(c);

    const active = document.activeElement;
    const hadFocus = active instanceof HTMLElement && grid.contains(active) ? active : null;
    items.forEach((meta, i) => {
      const c = cards.get(meta.id) ?? createCard(meta, view);
      if (c.meta !== meta || c.timeEl.textContent === '') updateCard(c, meta);
      else updateTime(c);
      if (grid.children[i] !== c.el) grid.insertBefore(c.el, grid.children[i] ?? null);
    });
    if (hadFocus && document.activeElement !== hadFocus && hadFocus.isConnected) hadFocus.focus();
  }

  /** Search/favourite filtering: toggles `hidden` only, never rebuilds. */
  function applyFilter(): void {
    const items = current();
    const matching = new Set(filterBoards(items, query, view === 'boards' && favOnly).map((m) => m.id));
    let shown = 0;
    for (const c of cards.values()) {
      const vis = matching.has(c.id);
      if (c.el.hidden === vis) c.el.hidden = !vis;
      if (vis) shown += 1;
    }
    ensureRoving();

    const filtered = query.trim() !== '' || (view === 'boards' && favOnly);
    const noun = view === 'boards' ? 'board' : 'trashed board';
    const n = items.length;
    count.textContent = filtered
      ? `${shown} of ${n} ${noun}${n === 1 ? '' : 's'}`
      : `${n} ${noun}${n === 1 ? '' : 's'}`;

    if (shown > 0) {
      showPane('grid');
      return;
    }
    if (n === 0) {
      if (view === 'boards') {
        setEmpty('No boards yet', 'Create your first board to start drawing.', {
          label: 'New blank board',
          run: () => void createBoard('blank'),
        });
      } else {
        setEmpty('Trash is empty', 'Boards you move to the trash stay here until you delete them for good.');
      }
    } else if (query.trim() === '' && favOnly) {
      setEmpty('No favourites yet', 'Use the star on a board to keep it here.', {
        label: 'Show all boards',
        run: () => {
          favOnly = false;
          updateChrome();
          applyFilter();
        },
      });
    } else {
      setEmpty(`No ${view === 'boards' ? 'boards' : 'trashed boards'} match “${query.trim()}”`, 'Try a different title or tag.', {
        label: 'Clear search',
        run: () => {
          query = '';
          search.value = '';
          applyFilter();
          search.focus();
        },
      });
    }
    showPane('empty');
  }

  function renderLoadError(err: unknown): void {
    const d = describeFsError(err, location());
    errorTitle.textContent = d.title;
    errorDetail.textContent = d.detail;
    const loc = location();
    errorPath.textContent = loc ? `Library: ${loc}` : '';
    errorPath.hidden = loc === '';
    errorPane.dataset.kind = d.kind;
    destroyAllCards();
    count.textContent = '';
    showPane('error');
  }

  function render(): void {
    updateChrome();
    if (!loadedOnce && loadErr === null) {
      showPane('loading');
      return;
    }
    if (!loadedOnce || (view === 'trash' && trashErr !== null)) {
      renderLoadError(view === 'trash' && loadedOnce ? trashErr : loadErr);
      return;
    }
    reconcile();
    applyFilter();
  }

  // -- notices ------------------------------------------------------------------
  function showNotice(text: string, action?: { label: string; run(): void }, isError = false): void {
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeText.textContent = text;
    notice.classList.toggle('is-error', isError);
    notice.setAttribute('role', isError ? 'alert' : 'group');
    noticeAction.hidden = !action;
    if (action) {
      noticeAction.textContent = action.label;
      noticeAction.onclick = () => {
        hideNotice();
        action.run();
      };
    }
    notice.hidden = false;
    if (!isError) noticeTimer = setTimeout(hideNotice, NOTICE_MS);
  }

  function hideNotice(): void {
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = null;
    notice.hidden = true;
  }
  noticeClose.addEventListener('click', hideNotice);

  function showCardError(c: Card, err: unknown, action: string): void {
    c.errEl.textContent = describeActionError(err, action);
    c.errEl.hidden = false;
  }

  /** Run one fs operation for a card: busy flag, error display, never throws. */
  async function guarded(c: Card, action: string, fn: () => Promise<void>): Promise<boolean> {
    if (c.busy || c.destroyed) return false;
    c.busy = true;
    c.el.setAttribute('aria-busy', 'true');
    c.errEl.hidden = true;
    try {
      await fn();
      return true;
    } catch (e) {
      if (!c.destroyed) showCardError(c, e, action);
      report(e);
      return false;
    } finally {
      c.busy = false;
      c.el.removeAttribute('aria-busy');
    }
  }

  // -- loading ------------------------------------------------------------------
  async function load(): Promise<void> {
    const seq = ++loadSeq;
    if (!loadedOnce) {
      loadErr = null;
      render();
    }
    try {
      await fs.init();
      const [b, t] = await Promise.allSettled([fs.list(), fs.listTrash()]);
      if (destroyed || seq !== loadSeq) return;
      if (b.status === 'rejected') throw b.reason;
      boards = b.value.map((m) => ({ ...m, tags: [...m.tags] }));
      if (t.status === 'fulfilled') {
        trashed = t.value.map((m) => ({ ...m, tags: [...m.tags] }));
        trashCount = trashed.length;
        trashErr = null;
      } else {
        trashErr = t.reason;
        trashCount = null;
      }
      loadedOnce = true;
      loadErr = null;
      render();
    } catch (e) {
      if (destroyed || seq !== loadSeq) return;
      report(e);
      if (loadedOnce) {
        // Keep showing what we have; say that the refresh failed.
        const d = describeFsError(e, location());
        showNotice(`${d.title}. ${d.detail}`, { label: 'Try again', run: () => void load() }, true);
      } else {
        loadErr = e;
        render();
      }
    }
  }

  // -- actions -------------------------------------------------------------------
  async function toggleFavourite(c: Card): Promise<void> {
    const next = !c.meta.favourite;
    const ok = await guarded(c, 'update favourite', () => fs.setFavourite(c.id, next));
    if (!ok || c.destroyed) return;
    c.meta.favourite = next;
    updateCard(c, c.meta);
    applyFilter();
  }

  function startRename(c: Card): void {
    if (c.mode !== 'boards' || c.busy || c.renaming || c.destroyed) return;
    c.renaming = true;
    c.errEl.hidden = true;
    const input = el('input', 'lib-rename');
    input.type = 'text';
    input.value = c.meta.title;
    input.setAttribute('aria-label', `Board title (Enter to save, Escape to cancel)`);
    input.maxLength = 200;
    let finished = false;

    const end = (refocus: boolean): void => {
      finished = true;
      c.renaming = false;
      input.replaceWith(c.titleEl);
      if (refocus) c.focusEl.focus();
    };
    const commit = (refocus: boolean): void => {
      if (finished) return;
      const next = input.value.trim();
      const prev = c.meta.title;
      end(refocus);
      if (next === '' || next === prev) {
        c.titleEl.textContent = prev;
        return;
      }
      c.meta.title = next;
      updateCard(c, c.meta);
      void guarded(c, 'rename', () => fs.rename(c.id, next)).then((ok) => {
        if (c.destroyed) return;
        if (!ok) {
          c.meta.title = prev;
          updateCard(c, c.meta);
        }
        if (sort === 'title') {
          reconcile();
          applyFilter();
        }
      });
    };
    const cancel = (): void => {
      if (finished) return;
      end(true);
      c.titleEl.textContent = c.meta.title;
    };

    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        commit(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    });
    input.addEventListener('blur', () => commit(false));
    c.titleEl.replaceWith(input);
    input.focus();
    input.select();
  }

  async function duplicate(c: Card): Promise<void> {
    let copy: BoardMeta | null = null;
    const ok = await guarded(c, 'duplicate', async () => {
      copy = await fs.duplicate(c.id);
    });
    const made = copy as BoardMeta | null;
    if (!ok || !made || destroyed) return;
    if (!boards.some((b) => b.id === made.id)) boards.unshift({ ...made, tags: [...made.tags] });
    render();
    cards.get(made.id)?.focusEl.focus();
    showNotice(`Duplicated as “${made.title}”.`);
  }

  function neighbourOf(c: Card): Card | null {
    const vis = visibleCards();
    const i = vis.indexOf(c);
    return vis[i + 1] ?? vis[i - 1] ?? null;
  }

  async function trashBoard(c: Card): Promise<void> {
    const next = neighbourOf(c);
    const meta = c.meta;
    const ok = await guarded(c, 'move to trash', () => fs.trash(c.id));
    if (!ok || destroyed) return;
    boards = boards.filter((b) => b.id !== meta.id);
    trashed = [meta, ...trashed.filter((b) => b.id !== meta.id)];
    trashCount = trashErr === null ? trashed.length : trashCount;
    render();
    (next && !next.destroyed ? next.focusEl : search).focus();
    showNotice(`Moved “${meta.title}” to trash.`, {
      label: 'Undo',
      run: () => void undoTrash(meta.id, meta.title),
    });
  }

  async function undoTrash(id: BoardId, title: string): Promise<void> {
    try {
      await fs.restore(id);
    } catch (e) {
      report(e);
      showNotice(describeActionError(e, `restore “${title}”`), undefined, true);
      return;
    }
    await load();
  }

  async function restoreBoard(c: Card): Promise<void> {
    const next = neighbourOf(c);
    const meta = c.meta;
    const ok = await guarded(c, 'restore', () => fs.restore(c.id));
    if (!ok || destroyed) return;
    trashed = trashed.filter((b) => b.id !== meta.id);
    trashCount = trashErr === null ? trashed.length : trashCount;
    boards = [meta, ...boards.filter((b) => b.id !== meta.id)];
    render();
    (next && !next.destroyed ? next.focusEl : tabBoards).focus();
    showNotice(`Restored “${meta.title}”.`);
  }

  // -- purge confirmation ----------------------------------------------------------
  let dlgReturnFocus: HTMLElement | null = null;
  let dlgCard: Card | null = null;
  let dlgPending = false;
  /** 'confirm' is the destructive purge dialog; 'name' is the create prompt. */
  let dlgMode: 'confirm' | 'name' = 'confirm';

  /**
   * Ask for a board name. Resolves to the trimmed name, or null if cancelled.
   *
   * A board is a real file on disk, and "Untitled board", "Untitled board 2"
   * is how a library becomes unsearchable. Naming it at creation costs one
   * keystroke-worth of effort and makes the gallery legible forever after.
   */
  function askName(initial: string, existing: readonly string[]): Promise<string | null> {
    return new Promise((resolve) => {
      if (dlgBackdrop.hidden === false) {
        resolve(null);
        return;
      }
      dlgReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dlgMode = 'name';
      dlgTitle.textContent = 'Name this board';
      dlgText.textContent = '';
      dlgText.hidden = true;
      dlgField.hidden = false;
      dlgInput.value = initial;
      dlgHint.textContent = '';
      dlgConfirm.textContent = 'Create board';
      dlgConfirm.className = 'lib-btn lib-primary';
      dlgCancel.disabled = false;
      dlgBackdrop.hidden = false;

      const taken = new Set(existing.map((t) => t.trim().toLowerCase()));

      const validate = (): boolean => {
        const v = dlgInput.value.trim();
        if (v.length === 0) {
          dlgHint.textContent = 'Give the board a name.';
          dlgConfirm.disabled = true;
          return false;
        }
        // Windows forbids these outright, and the name becomes a filename.
        if (/[\\/:*?"<>|]/.test(v)) {
          dlgHint.textContent = 'A name cannot contain \\ / : * ? " < > |';
          dlgConfirm.disabled = true;
          return false;
        }
        // A duplicate is allowed — ids keep the files distinct — but say so,
        // because two identical rows in the gallery is a confusing surprise.
        dlgHint.textContent = taken.has(v.toLowerCase()) ? 'You already have a board with this name.' : '';
        dlgConfirm.disabled = false;
        return true;
      };

      const finish = (value: string | null): void => {
        dlgInput.removeEventListener('input', onInput);
        dlgInput.removeEventListener('keydown', onKey);
        dlgConfirm.removeEventListener('click', onOk);
        dlgCancel.removeEventListener('click', onCancel);
        dlgMode = 'confirm';
        dlgField.hidden = true;
        dlgText.hidden = false;
        dlgConfirm.className = 'lib-btn lib-danger';
        closeDialog();
        resolve(value);
      };
      const onInput = (): void => void validate();
      const onOk = (): void => {
        if (validate()) finish(dlgInput.value.trim());
      };
      const onCancel = (): void => finish(null);
      const onKey = (e: KeyboardEvent): void => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onOk();
        }
      };

      dlgInput.addEventListener('input', onInput);
      dlgInput.addEventListener('keydown', onKey);
      dlgConfirm.addEventListener('click', onOk);
      dlgCancel.addEventListener('click', onCancel);

      validate();
      dlgInput.focus();
      dlgInput.select();
    });
  }

  function askPurge(c: Card): void {
    if (c.busy || dlgBackdrop.hidden === false) return;
    dlgCard = c;
    dlgReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const name = c.meta.title;
    dlgTitle.textContent = `Delete “${name}” forever?`;
    dlgText.textContent = `“${name}” and its thumbnail will be permanently deleted. This cannot be undone.`;
    dlgConfirm.textContent = `Delete “${name}” forever`;
    dlgConfirm.disabled = false;
    dlgCancel.disabled = false;
    dlgBackdrop.hidden = false;
    dlgCancel.focus(); // the safe choice is the default
  }

  function closeDialog(): void {
    dlgBackdrop.hidden = true;
    dlgPending = false;
    const back = dlgReturnFocus;
    dlgReturnFocus = null;
    dlgCard = null;
    if (back && back.isConnected) back.focus();
    else search.focus();
  }

  async function confirmPurge(): Promise<void> {
    // This listener lives for the life of the panel, so it also fires when the
    // dialog is being used to ask for a board name. Without this guard,
    // clicking "Create board" would run the delete path too.
    if (dlgMode !== 'confirm') return;
    const c = dlgCard;
    if (!c || dlgPending) return;
    dlgPending = true;
    dlgConfirm.disabled = true;
    dlgCancel.disabled = true;
    dlgConfirm.textContent = 'Deleting…';
    const id = c.id;
    const next = neighbourOf(c);
    const ok = await guarded(c, 'delete', () => fs.purge(id));
    if (destroyed) return;
    if (ok) {
      trashed = trashed.filter((b) => b.id !== id);
      trashCount = trashErr === null ? trashed.length : trashCount;
      dlgReturnFocus = null;
      closeDialog();
      render();
      (next && !next.destroyed ? next.focusEl : search).focus();
      showNotice('Deleted permanently.');
    } else {
      closeDialog();
    }
  }

  dlgCancel.addEventListener('click', () => {
    if (!dlgPending) closeDialog();
  });
  dlgConfirm.addEventListener('click', () => void confirmPurge());
  dlgBackdrop.addEventListener('mousedown', (e) => {
    if (e.target === dlgBackdrop && !dlgPending) closeDialog();
  });
  dlgBackdrop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!dlgPending) closeDialog();
    } else if (e.key === 'Tab') {
      const order = [dlgCancel, dlgConfirm].filter((b) => !b.disabled);
      if (order.length === 0) {
        e.preventDefault();
        return;
      }
      const i = order.indexOf(document.activeElement as HTMLButtonElement);
      const nextI = e.shiftKey ? (i <= 0 ? order.length - 1 : i - 1) : i === order.length - 1 ? 0 : i + 1;
      e.preventDefault();
      order[nextI]?.focus();
    }
  });

  // -- creation -----------------------------------------------------------------
  async function createBoard(templateId: string): Promise<void> {
    if (creating || destroyed) return;
    const tpl = getTemplate(templateId);

    // Ask BEFORE marking the UI busy: the dialog is the slow part, and
    // showing "Creating…" while nothing is happening would be a lie.
    const title = await askName(tpl.defaultTitle, boards.map((b) => b.title));
    if (title === null || destroyed) return;

    creating = true;
    updateChrome();
    try {
      const meta = await fs.create(title, tpl.build(title));
      if (destroyed) return;
      if (!boards.some((b) => b.id === meta.id)) boards.unshift({ ...meta, tags: [...meta.tags] });
      creating = false;
      if (loadedOnce) render();
      opts.onOpen(meta.id);
    } catch (e) {
      report(e);
      showNotice(describeActionError(e, 'create the board'), undefined, true);
    } finally {
      creating = false;
      if (!destroyed) updateChrome();
    }
  }

  // -- events ---------------------------------------------------------------------
  function setView(next: View): void {
    if (view === next) return;
    view = next;
    destroyAllCards();
    roving = null;
    hideNotice();
    render();
  }

  tabBoards.addEventListener('click', () => setView('boards'));
  tabTrash.addEventListener('click', () => setView('trash'));

  search.addEventListener('input', () => {
    query = search.value;
    if (loadedOnce) applyFilter();
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && search.value !== '') {
      e.preventDefault();
      search.value = '';
      query = '';
      applyFilter();
    } else if (e.key === 'ArrowDown') {
      const first = visibleCards()[0];
      if (first) {
        e.preventDefault();
        first.focusEl.focus();
      }
    }
  });

  sortSel.addEventListener('change', () => {
    sort = sortSel.value as SortKey;
    if (loadedOnce) {
      reconcile();
      applyFilter();
    }
  });

  favBtn.addEventListener('click', () => {
    favOnly = !favOnly;
    updateChrome();
    if (loadedOnce) applyFilter();
  });

  newBtn.addEventListener('click', () => void createBoard(tplSel.value));
  errorRetry.addEventListener('click', () => void load());

  function columnsOf(vis: Card[]): number {
    const first = vis[0];
    if (!first) return 1;
    const top = first.el.offsetTop;
    let n = 0;
    for (const c of vis) {
      if (c.el.offsetTop !== top) break;
      n += 1;
    }
    return Math.max(1, n);
  }

  grid.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement) return;
    const c = cardByEl.get(target.closest('.lib-card') as Element);
    if (!c) return;

    if (e.key === 'F2' && c.mode === 'boards') {
      e.preventDefault();
      startRename(c);
      return;
    }
    if (e.key === 'Delete' && c.mode === 'boards') {
      e.preventDefault();
      void trashBoard(c);
      return;
    }
    if (target !== c.focusEl) return; // arrows only navigate from the card's main control
    const vis = visibleCards();
    const i = vis.indexOf(c);
    let to = i;
    switch (e.key) {
      case 'ArrowRight':
        to = i + 1;
        break;
      case 'ArrowLeft':
        to = i - 1;
        break;
      case 'ArrowDown':
        to = i + columnsOf(vis);
        break;
      case 'ArrowUp':
        to = i - columnsOf(vis);
        break;
      case 'Home':
        to = 0;
        break;
      case 'End':
        to = vis.length - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    if (to < 0 && e.key === 'ArrowUp') {
      search.focus();
      return;
    }
    const dest = vis[Math.max(0, Math.min(vis.length - 1, to))];
    if (dest && dest !== c) dest.focusEl.focus();
  });

  const tick = setInterval(() => {
    if (!destroyed) for (const c of cards.values()) updateTime(c);
  }, TICK_MS);

  // -- start ------------------------------------------------------------------------
  updateChrome();
  showPane('loading');
  const ready = load();

  return {
    refresh: () => load(),
    ready,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      clearInterval(tick);
      if (noticeTimer) clearTimeout(noticeTimer);
      io?.disconnect();
      thumbQueue.length = 0;
      destroyAllCards();
      root.remove();
    },
  };
}
