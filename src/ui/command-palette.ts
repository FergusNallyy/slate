/**
 * Command palette (Ctrl+K) and the `?` shortcut cheat-sheet.
 *
 * Both are generated from the command registry, so neither can drift from what
 * the keys actually do. The DOM is built once; typing filters, reorders and
 * highlights the existing nodes in place.
 */

import type { Editor } from '@/editor';
import {
  GROUP_ORDER,
  commandDisabledReason,
  getCommands,
  setCommandHost,
  subscribeCommands,
  type Command,
  type CommandGroup,
} from './commands';
import {
  formatShortcutParts,
  getShortcutVersion,
  mountShortcuts,
  primaryShortcut,
  subscribeShortcuts,
  effectiveShortcuts,
} from './shortcuts';
import './palette.css';

// ---------------------------------------------------------------------------
// Fuzzy matching (pure)
// ---------------------------------------------------------------------------

export interface FuzzyResult {
  /** Higher is better. Prefix > word-prefix > substring > scattered subsequence. */
  score: number;
  /** Indices into the text of each matched character, ascending. */
  indices: number[];
}

const SCORE_PREFIX = 1000;
const SCORE_WORD = 800;
const SCORE_SUBSTRING = 600;
const SCORE_SUBSEQ_MAX = 400;

const isWordStart = (text: string, i: number): boolean => i === 0 || !/[a-z0-9]/i.test(text.charAt(i - 1));

function matchToken(tok: string, text: string): FuzzyResult | null {
  const range = (from: number, n: number): number[] => Array.from({ length: n }, (_, k) => from + k);
  const lenPenalty = (text.length - tok.length) * 0.5;

  // Contiguous: prefer a prefix, then a word start, then anywhere.
  let best: FuzzyResult | null = null;
  for (let at = text.indexOf(tok); at !== -1; at = text.indexOf(tok, at + 1)) {
    const base = at === 0 ? SCORE_PREFIX : isWordStart(text, at) ? SCORE_WORD : SCORE_SUBSTRING;
    const score = base - at - lenPenalty;
    if (!best || score > best.score) best = { score, indices: range(at, tok.length) };
  }
  if (best) return best;

  // Scattered subsequence, leftmost. Reward runs and word starts, punish gaps.
  const indices: number[] = [];
  let from = 0;
  for (const ch of tok) {
    const i = text.indexOf(ch, from);
    if (i === -1) return null;
    indices.push(i);
    from = i + 1;
  }
  let score = 200;
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k]!;
    if (k > 0 && i === indices[k - 1]! + 1) score += 12;
    if (isWordStart(text, i)) score += 15;
  }
  const span = indices[indices.length - 1]! - indices[0]! + 1;
  score -= (span - tok.length) * 2 + indices[0]! + lenPenalty;
  return { score: Math.min(SCORE_SUBSEQ_MAX, Math.max(1, score)), indices };
}

/**
 * Match `query` against `text`, case-insensitively. Whitespace-separated words
 * in the query must each match (in any order), so "png export" finds
 * "Export as PNG". Returns null when something does not match. An empty query
 * matches everything with score 0.
 */
export function fuzzyMatch(query: string, text: string): FuzzyResult | null {
  const toks = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (toks.length === 0) return { score: 0, indices: [] };
  const hay = text.toLowerCase();
  let score = 0;
  const all = new Set<number>();
  for (const t of toks) {
    const m = matchToken(t, hay);
    if (!m) return null;
    score += m.score;
    for (const i of m.indices) all.add(i);
  }
  return { score: score / toks.length, indices: [...all].sort((a, b) => a - b) };
}

export interface CommandMatch {
  command: Command;
  score: number;
  /** Highlight positions in `command.title`; empty when only keywords/group matched. */
  indices: number[];
}

/** Rank one command: title beats keywords/group, which score at half weight and highlight nothing. */
export function matchCommand(query: string, cmd: Command): CommandMatch | null {
  const t = fuzzyMatch(query, cmd.title);
  if (t) return { command: cmd, score: t.score, indices: t.indices };
  const extra = [...(cmd.keywords ?? []), cmd.group ?? ''].join(' ');
  const k = extra ? fuzzyMatch(query, extra) : null;
  return k ? { command: cmd, score: k.score * 0.5, indices: [] } : null;
}

/** Filter + sort. Stable for equal scores (registry order). */
export function rankCommands(query: string, commands: readonly Command[]): CommandMatch[] {
  const out: CommandMatch[] = [];
  for (const c of commands) {
    const m = matchCommand(query, c);
    if (m) out.push(m);
  }
  return out.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------
// Recents
// ---------------------------------------------------------------------------

export const RECENT_STORAGE_KEY = 'slate.palette.recent.v1';
const RECENT_MAX = 6;

export function loadRecentCommands(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function recordRecentCommand(id: string): void {
  try {
    const next = [id, ...loadRecentCommands().filter((x) => x !== id)].slice(0, RECENT_MAX);
    globalThis.localStorage?.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Restricted context: recents just don't persist.
  }
}

// ---------------------------------------------------------------------------
// Shared overlay plumbing
// ---------------------------------------------------------------------------

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

function trapTab(e: KeyboardEvent, root: HTMLElement): void {
  const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => !el.hasAttribute('disabled'));
  if (items.length === 0) {
    e.preventDefault();
    return;
  }
  const first = items[0]!;
  const last = items[items.length - 1]!;
  const active = document.activeElement;
  if (e.shiftKey && (active === first || !root.contains(active))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (active === last || !root.contains(active))) {
    e.preventDefault();
    first.focus();
  }
}

interface Overlay {
  root: HTMLElement;
  panel: HTMLElement;
  isOpen(): boolean;
  show(): void;
  hide(): void;
  destroy(): void;
}

/**
 * A modal shell that is always in the DOM and toggles `data-open`, so enter and
 * exit can transition (transform + opacity only). `inert` while closed keeps it
 * out of the tab order and the accessibility tree.
 */
function createOverlay(parent: HTMLElement, cls: string, label: string, onDismiss: () => void): Overlay {
  const root = document.createElement('div');
  root.className = `palette-surface ${cls}-root`;
  root.setAttribute('inert', '');
  root.setAttribute('aria-hidden', 'true');

  const backdrop = document.createElement('div');
  backdrop.className = 'palette-backdrop';
  backdrop.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    onDismiss();
  });

  const panel = document.createElement('div');
  panel.className = cls;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', label);

  root.append(backdrop, panel);
  parent.appendChild(root);

  // Nothing typed inside an overlay may reach tool or app shortcuts on window.
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') trapTab(e, panel);
    e.stopPropagation();
  });

  let open = false;
  return {
    root,
    panel,
    isOpen: () => open,
    show() {
      open = true;
      root.removeAttribute('inert');
      root.removeAttribute('aria-hidden');
      // Force the closed style to be computed once so the transition runs.
      void root.offsetWidth;
      root.dataset.open = 'true';
    },
    hide() {
      open = false;
      delete root.dataset.open;
      root.setAttribute('inert', '');
      root.setAttribute('aria-hidden', 'true');
    },
    destroy() {
      root.remove();
    },
  };
}

function restoreFocus(editor: Editor, previous: Element | null): void {
  const el = previous as HTMLElement | null;
  if (el && el.isConnected && el !== document.body && el !== document.documentElement && typeof el.focus === 'function') {
    el.focus();
  } else {
    editor.host.focus();
  }
}

function renderKeys(into: HTMLElement, shortcut: string | undefined): void {
  const key = shortcut ?? '';
  if (into.dataset.keys === key) return;
  into.dataset.keys = key;
  into.replaceChildren();
  if (!shortcut) return;
  for (const part of formatShortcutParts(shortcut)) {
    const k = document.createElement('kbd');
    k.textContent = part;
    into.appendChild(k);
  }
}

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

export interface PaletteOptions {
  /** Where the overlay mounts. Default: document.body. */
  parent?: HTMLElement;
}

export interface CommandPalette {
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  destroy(): void;
  /** The root element, for tests and hosts that need to position it. */
  readonly element: HTMLElement;
}

interface Row {
  cmd: Command;
  el: HTMLLIElement;
  title: HTMLSpanElement;
  reason: HTMLSpanElement;
  tag: HTMLSpanElement;
  keys: HTMLSpanElement;
  enabled: boolean;
  /** Last rendered highlight, to skip DOM writes when unchanged. */
  hl: string;
}

export function createCommandPalette(editor: Editor, opts: PaletteOptions = {}): CommandPalette {
  const uid = `palette-${Math.random().toString(36).slice(2, 7)}`;
  const overlay = createOverlay(opts.parent ?? document.body, 'palette', 'Command palette', () => close());
  const { panel } = overlay;

  const searchRow = document.createElement('div');
  searchRow.className = 'palette-search';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'palette-input';
  input.placeholder = 'Type a command…';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-label', 'Search commands');
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-controls', `${uid}-list`);
  input.setAttribute('aria-autocomplete', 'list');
  searchRow.appendChild(input);

  const list = document.createElement('ul');
  list.id = `${uid}-list`;
  list.className = 'palette-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Commands');

  const cursor = document.createElement('li');
  cursor.className = 'palette-cursor';
  cursor.setAttribute('aria-hidden', 'true');
  cursor.setAttribute('role', 'presentation');

  const empty = document.createElement('div');
  empty.className = 'palette-empty';
  empty.textContent = 'No matching commands';
  empty.hidden = true;

  const status = document.createElement('div');
  status.className = 'palette-sr';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const foot = document.createElement('div');
  foot.className = 'palette-foot';
  foot.innerHTML = '<span><kbd>↑</kbd><kbd>↓</kbd> navigate</span><span><kbd>↵</kbd> run</span><span><kbd>Esc</kbd> close</span>';

  panel.append(searchRow, list, empty, foot, status);

  // Headers are persistent nodes too: one per group plus "Recent".
  const headers = new Map<string, HTMLLIElement>();
  const header = (name: string): HTMLLIElement => {
    let h = headers.get(name);
    if (!h) {
      h = document.createElement('li');
      h.className = 'palette-group';
      h.setAttribute('role', 'presentation');
      h.textContent = name;
      headers.set(name, h);
    }
    return h;
  };

  const rows = new Map<string, Row>();
  let visible: Row[] = []; // rows currently shown, in display order
  let active = -1;
  let previousFocus: Element | null = null;
  let dirty = true;
  let seenShortcutVersion = -1;

  list.appendChild(cursor);

  function makeRow(cmd: Command): Row {
    const el = document.createElement('li');
    el.className = 'palette-row';
    el.id = `${uid}-opt-${cmd.id.replace(/[^a-z0-9]/gi, '-')}`;
    el.setAttribute('role', 'option');
    el.setAttribute('aria-selected', 'false');
    const title = document.createElement('span');
    title.className = 'palette-title';
    title.textContent = cmd.title;
    const reason = document.createElement('span');
    reason.className = 'palette-reason';
    const tag = document.createElement('span');
    tag.className = 'palette-tag';
    tag.textContent = cmd.group ?? '';
    const keys = document.createElement('span');
    keys.className = 'palette-keys';
    el.append(title, reason, tag, keys);
    return { cmd, el, title, reason, tag, keys, enabled: true, hl: '' };
  }

  /** Add rows for new commands, drop rows for removed ones. Existing rows are untouched. */
  function syncRows(): void {
    const live = getCommands();
    const ids = new Set(live.map((c) => c.id));
    for (const [id, r] of rows) {
      if (!ids.has(id)) {
        r.el.remove();
        rows.delete(id);
      }
    }
    for (const c of live) {
      if (!rows.has(c.id)) {
        const r = makeRow(c);
        rows.set(c.id, r);
        r.el.hidden = true;
        list.appendChild(r.el);
      }
    }
    dirty = false;
  }

  function refreshState(): void {
    const sv = getShortcutVersion();
    for (const r of rows.values()) {
      const reason = commandDisabledReason(r.cmd, editor);
      r.enabled = reason === null;
      r.el.setAttribute('aria-disabled', String(!r.enabled));
      r.reason.textContent = reason ?? '';
      if (sv !== seenShortcutVersion || !r.keys.dataset.keys) renderKeys(r.keys, primaryShortcut(r.cmd));
    }
    seenShortcutVersion = sv;
  }

  function setHighlight(r: Row, indices: number[]): void {
    const sig = indices.join(',');
    if (r.hl === sig) return;
    r.hl = sig;
    const text = r.cmd.title;
    if (indices.length === 0) {
      r.title.textContent = text;
      return;
    }
    const frag = document.createDocumentFragment();
    const hit = new Set(indices);
    let i = 0;
    while (i < text.length) {
      const on = hit.has(i);
      let j = i;
      while (j < text.length && hit.has(j) === on) j++;
      const chunk = text.slice(i, j);
      if (on) {
        const m = document.createElement('mark');
        m.textContent = chunk;
        frag.appendChild(m);
      } else {
        frag.appendChild(document.createTextNode(chunk));
      }
      i = j;
    }
    r.title.replaceChildren(frag);
  }

  /** Put `order` (rows and headers) at the front of the list, moving only what is out of place. */
  function arrange(order: HTMLElement[]): void {
    const shown = new Set<HTMLElement>(order);
    let anchor: ChildNode | null = cursor.nextSibling;
    for (const el of order) {
      if (el === anchor) {
        anchor = el.nextSibling;
      } else {
        list.insertBefore(el, anchor);
      }
    }
    for (const r of rows.values()) r.el.hidden = !shown.has(r.el);
    for (const h of headers.values()) h.hidden = !shown.has(h);
  }

  function filter(): void {
    const q = input.value.trim();
    const order: HTMLElement[] = [];
    const next: Row[] = [];

    if (q === '') {
      const recent = loadRecentCommands()
        .map((id) => rows.get(id))
        .filter((r): r is Row => r !== undefined && r.enabled);
      const used = new Set(recent);
      if (recent.length) {
        order.push(header('Recent'));
        for (const r of recent) {
          order.push(r.el);
          next.push(r);
        }
      }
      const byGroup = new Map<string, Row[]>();
      for (const r of rows.values()) {
        if (used.has(r)) continue;
        const g = r.cmd.group ?? 'Other';
        (byGroup.get(g) ?? byGroup.set(g, []).get(g)!).push(r);
      }
      const groups = [...GROUP_ORDER as readonly string[], ...[...byGroup.keys()].filter((g) => !(GROUP_ORDER as readonly string[]).includes(g))];
      for (const g of groups) {
        const rs = byGroup.get(g);
        if (!rs?.length) continue;
        order.push(header(g));
        for (const r of rs) {
          order.push(r.el);
          next.push(r);
        }
      }
      for (const r of next) {
        setHighlight(r, []);
        r.tag.hidden = true;
      }
    } else {
      const ranked = rankCommands(q, Array.from(rows.values(), (r) => r.cmd));
      // Disabled commands stay discoverable but never outrank what you can run now.
      ranked.sort((a, b) => Number(rows.get(b.command.id)!.enabled) - Number(rows.get(a.command.id)!.enabled) || b.score - a.score);
      for (const m of ranked) {
        const r = rows.get(m.command.id)!;
        setHighlight(r, m.indices);
        r.tag.hidden = false;
        order.push(r.el);
        next.push(r);
      }
    }

    arrange(order);
    visible = next;
    empty.hidden = next.length > 0;
    status.textContent = next.length === 0 ? 'No matching commands' : `${next.length} command${next.length === 1 ? '' : 's'}`;
    // Default selection: the first runnable row.
    const firstEnabled = visible.findIndex((r) => r.enabled);
    setActive(visible.length ? (firstEnabled === -1 ? 0 : firstEnabled) : -1, false);
  }

  function setActive(i: number, scroll = true): void {
    const prev = visible[active];
    if (prev) prev.el.setAttribute('aria-selected', 'false');
    active = i;
    const cur = visible[i];
    if (!cur) {
      input.removeAttribute('aria-activedescendant');
      cursor.style.opacity = '0';
      return;
    }
    cur.el.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', cur.el.id);
    if (scroll && typeof cur.el.scrollIntoView === 'function') cur.el.scrollIntoView({ block: 'nearest' });
    cursor.style.opacity = '1';
    cursor.style.height = `${cur.el.offsetHeight}px`;
    cursor.style.transform = `translateY(${cur.el.offsetTop}px)`;
  }

  function move(delta: number): void {
    if (visible.length === 0) return;
    setActive((active + delta + visible.length) % visible.length);
  }

  function runActive(): void {
    const r = visible[active];
    if (!r) return;
    if (!r.enabled) {
      // Say why instead of silently doing nothing.
      editor.toast(`${r.cmd.title}: ${r.reason.textContent || 'not available right now'}`);
      return;
    }
    recordRecentCommand(r.cmd.id);
    close(false);
    editor.host.focus();
    try {
      const res = r.cmd.run(editor);
      if (res && typeof (res as Promise<void>).catch === 'function') {
        (res as Promise<void>).catch((err: unknown) => editor.toast(String((err as Error)?.message ?? err)));
      }
    } catch (err) {
      editor.toast(String((err as Error)?.message ?? err));
    }
  }

  input.addEventListener('input', filter);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === 'ArrowDown' || (mod && e.key.toLowerCase() === 'n')) {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp' || (mod && e.key.toLowerCase() === 'p')) {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      move(5);
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      move(-5);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runActive();
    } else if (e.key === 'Escape' || (mod && e.key.toLowerCase() === 'k')) {
      e.preventDefault();
      close();
    }
  });

  // Keep focus in the input: rows are chosen by pointer, never focused.
  list.addEventListener('pointerdown', (e) => e.preventDefault());
  list.addEventListener('pointermove', (e) => {
    const li = (e.target as HTMLElement).closest('.palette-row');
    const i = visible.findIndex((r) => r.el === li);
    if (i !== -1 && i !== active) setActive(i, false);
  });
  list.addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest('.palette-row');
    const i = visible.findIndex((r) => r.el === li);
    if (i === -1) return;
    setActive(i, false);
    runActive();
  });

  const offCmds = subscribeCommands(() => {
    dirty = true;
  });
  const offKeys = subscribeShortcuts(() => {
    seenShortcutVersion = -1;
  });

  function open(): void {
    if (overlay.isOpen()) return;
    previousFocus = document.activeElement;
    if (dirty || rows.size === 0) syncRows();
    input.value = '';
    refreshState();
    filter();
    overlay.show();
    input.focus();
    // Layout is valid now; place the cursor on the active row without a slide.
    cursor.style.transition = 'none';
    setActive(active, false);
    void cursor.offsetWidth;
    cursor.style.transition = '';
  }

  function close(restore = true): void {
    if (!overlay.isOpen()) return;
    overlay.hide();
    if (restore) restoreFocus(editor, previousFocus);
    previousFocus = null;
  }

  return {
    open,
    close: () => close(),
    toggle: () => (overlay.isOpen() ? close() : open()),
    isOpen: () => overlay.isOpen(),
    destroy() {
      offCmds();
      offKeys();
      overlay.destroy();
    },
    element: overlay.root,
  };
}

// ---------------------------------------------------------------------------
// Cheat-sheet
// ---------------------------------------------------------------------------

export interface CheatSheet {
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  destroy(): void;
  readonly element: HTMLElement;
}

/** Commands that have at least one live shortcut, grouped in display order. Pure; used by the sheet and tests. */
export function shortcutsByGroup(commands: readonly Command[] = getCommands()): { group: string; commands: Command[] }[] {
  const by = new Map<string, Command[]>();
  for (const c of commands) {
    if (effectiveShortcuts(c).length === 0) continue;
    const g = c.group ?? 'Other';
    (by.get(g) ?? by.set(g, []).get(g)!).push(c);
  }
  const order = [...(GROUP_ORDER as readonly string[]), ...[...by.keys()].filter((g) => !(GROUP_ORDER as readonly string[]).includes(g))];
  return order.filter((g) => by.has(g)).map((g) => ({ group: g, commands: by.get(g)! }));
}

export function createCheatSheet(editor: Editor, opts: PaletteOptions = {}): CheatSheet {
  const overlay = createOverlay(opts.parent ?? document.body, 'cheat-sheet', 'Keyboard shortcuts', () => close());
  const { panel } = overlay;

  const head = document.createElement('div');
  head.className = 'cheat-head';
  const h = document.createElement('h2');
  h.className = 'cheat-title';
  h.textContent = 'Keyboard shortcuts';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'cheat-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => close());
  head.append(h, closeBtn);

  const body = document.createElement('div');
  body.className = 'cheat-body';
  panel.append(head, body);
  panel.setAttribute('aria-labelledby', 'cheat-sheet-title');
  h.id = 'cheat-sheet-title';
  panel.removeAttribute('aria-label');

  let previousFocus: Element | null = null;
  let dirty = true;
  let seenVersion = -1;
  const offCmds = subscribeCommands(() => {
    dirty = true;
  });

  function render(): void {
    body.replaceChildren();
    for (const { group, commands } of shortcutsByGroup()) {
      const sec = document.createElement('section');
      sec.className = 'cheat-group';
      const gh = document.createElement('h3');
      gh.textContent = group as CommandGroup;
      const dl = document.createElement('dl');
      for (const c of commands) {
        const dt = document.createElement('dt');
        dt.textContent = c.title;
        const dd = document.createElement('dd');
        effectiveShortcuts(c).forEach((s, i) => {
          if (i > 0) dd.appendChild(document.createTextNode(' '));
          const group = document.createElement('span');
          group.className = 'cheat-combo';
          for (const part of formatShortcutParts(s)) {
            const k = document.createElement('kbd');
            k.textContent = part;
            group.appendChild(k);
          }
          dd.appendChild(group);
        });
        dl.append(dt, dd);
      }
      sec.append(gh, dl);
      body.appendChild(sec);
    }
  }

  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.key === '?') {
      e.preventDefault();
      close();
    }
  });

  function open(): void {
    if (overlay.isOpen()) return;
    previousFocus = document.activeElement;
    const v = getShortcutVersion();
    if (dirty || v !== seenVersion) {
      render();
      dirty = false;
      seenVersion = v;
    }
    overlay.show();
    closeBtn.focus();
  }

  function close(): void {
    if (!overlay.isOpen()) return;
    overlay.hide();
    restoreFocus(editor, previousFocus);
    previousFocus = null;
  }

  return {
    open,
    close,
    toggle: () => (overlay.isOpen() ? close() : open()),
    isOpen: () => overlay.isOpen(),
    destroy() {
      offCmds();
      overlay.destroy();
    },
    element: overlay.root,
  };
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

export interface MountCommandUiOptions extends PaletteOptions {
  /** Keymap target. Default `editor.host`. Pass the app root to cover the chrome too. */
  shortcutTarget?: EventTarget;
  /** Set false to mount the palette and cheat-sheet without binding any keys. */
  bindShortcuts?: boolean;
}

export interface CommandUi {
  palette: CommandPalette;
  cheatSheet: CheatSheet;
  destroy(): void;
}

/**
 * Opt-in one-call setup: builds the palette and cheat-sheet, tells the command
 * registry how to open them (so `Ctrl+K` and `?` are ordinary commands), and
 * binds the keymap to the host element.
 */
export function mountCommandPalette(editor: Editor, opts: MountCommandUiOptions = {}): CommandUi {
  const palette = createCommandPalette(editor, opts);
  const cheatSheet = createCheatSheet(editor, opts);
  const restoreHost = setCommandHost({
    openPalette: () => {
      cheatSheet.close();
      palette.toggle();
    },
    openCheatSheet: () => {
      palette.close();
      cheatSheet.toggle();
    },
  });
  const keys =
    opts.bindShortcuts === false
      ? null
      : mountShortcuts(editor, opts.shortcutTarget ? { target: opts.shortcutTarget } : {});
  return {
    palette,
    cheatSheet,
    destroy() {
      keys?.destroy();
      restoreHost();
      palette.destroy();
      cheatSheet.destroy();
    },
  };
}

