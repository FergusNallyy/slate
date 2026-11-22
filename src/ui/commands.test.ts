// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, createEmptyDoc } from '@/core/store';
import { createHistory } from '@/core/history';
import type { Shape, ShapeId } from '@/core/types';
import type { Editor } from '@/editor';
import { TIDY_MENU } from '@/layout/live-tidy';
import {
  BUILTIN_COMMANDS,
  clearClipboard,
  commandDisabledReason,
  getCommand,
  getCommands,
  isCommandEnabled,
  registerCommand,
  runCommand,
  setCommandHost,
  tidyCommandId,
  type Command,
} from '@/ui/commands';
import {
  SHORTCUT_STORAGE_KEY,
  effectiveShortcuts,
  formatShortcut,
  isIgnoredTarget,
  matchesShortcut,
  mountShortcuts,
  parseShortcut,
  reloadShortcutOverrides,
  resetShortcutOverrides,
  setShortcutOverride,
} from '@/ui/shortcuts';
import {
  createCheatSheet,
  createCommandPalette,
  fuzzyMatch,
  rankCommands,
  shortcutsByGroup,
} from '@/ui/command-palette';

// ---------------------------------------------------------------------------
// A small real-ish editor: real store + history, stubbed selection and camera.
// ---------------------------------------------------------------------------

function makeEditor() {
  const store = createStore(createEmptyDoc('Test'));
  const history = createHistory(store);
  let ids: ShapeId[] = [];
  const toasts: string[] = [];
  const calls: string[] = [];
  const nav: unknown[] = [{ frame: null, name: 'Page' }];
  const host = document.createElement('div');
  host.tabIndex = 0;
  document.body.appendChild(host);

  const selection = {
    get ids() {
      return ids;
    },
    get shapes() {
      return ids.map((id) => store.expect(id));
    },
    get isEmpty() {
      return ids.length === 0;
    },
    set(next: readonly ShapeId[]) {
      ids = [...next];
    },
    clear() {
      ids = [];
    },
    selectAll() {
      ids = store.ordered().map((s) => s.id);
    },
  };

  const editor = {
    store,
    history,
    selection,
    host,
    nav,
    camera: { cx: 0, cy: 0, mantissa: 1, decade: 0 },
    renderer: { invalidate: () => calls.push('invalidate') },
    theme: { effective: 'light', setMode: (m: string) => calls.push(`theme:${m}`), resolve: () => '#000' },
    toast: (m: string) => toasts.push(m),
    setTool: (t: string) => calls.push(`tool:${t}`),
    undo: () => history.undo(),
    redo: () => history.redo(),
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: () => calls.push('back'),
    goForward: () => calls.push('forward'),
    findNearestWork: () => true,
    zoomToFit: () => calls.push('fit'),
    zoomToSelection: () => calls.push('zoomSel'),
    popLevel: () => calls.push('pop'),
    diveInto: (id: string) => calls.push(`dive:${id}`),
  } as unknown as Editor;
  return { editor, store, history, selection, toasts, calls, nav, host };
}

function addRect(store: ReturnType<typeof createStore>, x = 0): ShapeId {
  return store.transact('seed', (tx) =>
    tx.add({
      type: 'geo',
      geo: 'rect',
      x,
      y: 0,
      w: 50,
      h: 50,
      opacity: 1,
      style: { stroke: 't:ink', fill: 't:accent1', fillStyle: 'none', strokeWidth: 'm', dash: 'solid', sketchiness: 0 },
      label: { text: '', font: 'sans', fontSize: 16, bold: false, italic: false, align: 'left', valign: 'middle', color: 't:ink' },
    } as unknown as Partial<Shape> & Pick<Shape, 'type'>).id
  );
}

function key(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  return new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
}

beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
  reloadShortcutOverrides();
  clearClipboard();
});

afterEach(() => {
  document.body.replaceChildren();
});

// ---------------------------------------------------------------------------
// Registry integrity
// ---------------------------------------------------------------------------

describe('command registry', () => {
  it('has no duplicate ids', () => {
    const ids = BUILTIN_COMMANDS.map((c) => c.id);
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    expect(dupes).toEqual([]);
  });

  it('never has two commands claiming the same default shortcut', () => {
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const c of BUILTIN_COMMANDS) {
      for (const s of [c.shortcut, ...(c.altShortcuts ?? [])]) {
        if (!s) continue;
        const spec = parseShortcut(s);
        expect(spec, `${c.id}: "${s}" must parse`).not.toBeNull();
        const norm = JSON.stringify(spec);
        const prev = seen.get(norm);
        if (prev) clashes.push(`${s} is claimed by both ${prev} and ${c.id}`);
        seen.set(norm, c.id);
      }
    }
    expect(clashes).toEqual([]);
  });

  it('carries every TIDY_MENU entry, with its shortcut', () => {
    for (const item of TIDY_MENU) {
      const cmd = getCommand(tidyCommandId(item.op));
      expect(cmd, item.label).toBeDefined();
      expect(cmd!.title).toBe(item.label);
      expect(cmd!.shortcut).toBe(item.shortcut);
      expect(cmd!.group).toBe('Tidy');
    }
  });

  it('covers every requirement from main.ts', () => {
    const need = [
      'edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.duplicate', 'edit.delete', 'edit.selectAll',
      'nav.back', 'nav.forward', 'nav.findWork', 'nav.nextCluster', 'nav.dive', 'nav.pop',
      'view.fit', 'view.selection', 'view.background', 'view.theme', 'view.palette', 'view.shortcuts',
      'board.exportPng', 'board.exportSvg', 'board.exportJson', 'board.copyPng', 'board.new', 'board.open',
      'tool.select', 'tool.rect', 'tool.ellipse', 'tool.diamond', 'tool.eyedropper',
    ];
    for (const id of need) expect(getCommand(id), id).toBeDefined();
    expect(getCommand('tool.rect')!.shortcut).toBe('r');
    expect(getCommand('view.background')!.shortcut).toBe('g');
    expect(getCommand('view.theme')!.shortcut).toBe('k');
  });

  it('registerCommand rejects duplicates and unregisters cleanly', () => {
    const c: Command = { id: 'test.extra', title: 'Extra', enabled: () => true, run: () => {} };
    const off = registerCommand(c);
    expect(getCommands()).toContain(c);
    expect(() => registerCommand({ ...c })).toThrow(/already registered/);
    off();
    expect(getCommand('test.extra')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// enabled / disabled follows editor state
// ---------------------------------------------------------------------------

describe('enabled state', () => {
  it('tracks selection, history and the tidy minimum', () => {
    const { editor, store, selection } = makeEditor();
    const del = getCommand('edit.delete')!;
    const undo = getCommand('edit.undo')!;
    const align = getCommand('tidy.align.left')!;
    const distribute = getCommand('tidy.distribute.horizontal')!;

    expect(isCommandEnabled(del, editor)).toBe(false);
    expect(commandDisabledReason(del, editor)).toBe('Select something first');
    expect(isCommandEnabled(undo, editor)).toBe(false);

    const a = addRect(store, 0);
    const b = addRect(store, 100);
    const c = addRect(store, 200);
    expect(isCommandEnabled(undo, editor)).toBe(true);

    selection.set([a]);
    expect(isCommandEnabled(del, editor)).toBe(true);
    expect(isCommandEnabled(align, editor)).toBe(false);
    expect(commandDisabledReason(align, editor)).toMatch(/at least 2/);

    selection.set([a, b]);
    expect(isCommandEnabled(align, editor)).toBe(true);
    expect(isCommandEnabled(distribute, editor)).toBe(false);
    selection.set([a, b, c]);
    expect(isCommandEnabled(distribute, editor)).toBe(true);
    expect(commandDisabledReason(distribute, editor)).toBeNull();
  });

  it('host-dependent commands are disabled until the host provides them', async () => {
    const { editor } = makeEditor();
    const open = getCommand('board.open')!;
    expect(isCommandEnabled(open, editor)).toBe(false);
    const fn = vi.fn();
    const restore = setCommandHost({ openBoardLibrary: fn });
    expect(isCommandEnabled(open, editor)).toBe(true);
    expect(await runCommand('board.open', editor)).toBe(true);
    expect(fn).toHaveBeenCalledOnce();
    restore();
    expect(isCommandEnabled(open, editor)).toBe(false);
  });

  it('runCommand refuses disabled commands', async () => {
    const { editor } = makeEditor();
    expect(await runCommand('edit.delete', editor)).toBe(false);
    expect(await runCommand('nope.nothing', editor)).toBe(false);
  });

  it('copy then paste round-trips shapes and selects the copies', async () => {
    const { editor, store, selection } = makeEditor();
    const a = addRect(store, 0);
    selection.set([a]);
    expect(isCommandEnabled(getCommand('edit.paste')!, editor)).toBe(false);
    await runCommand('edit.copy', editor);
    expect(isCommandEnabled(getCommand('edit.paste')!, editor)).toBe(true);
    await runCommand('edit.paste', editor);
    expect(store.ordered()).toHaveLength(2);
    expect(selection.ids).toHaveLength(1);
    expect(selection.ids[0]).not.toBe(a);
  });

  it('cut removes the shape but paste brings it back', async () => {
    const { editor, store, selection } = makeEditor();
    selection.set([addRect(store)]);
    await runCommand('edit.cut', editor);
    expect(store.ordered()).toHaveLength(0);
    await runCommand('edit.paste', editor);
    expect(store.ordered()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// matchesShortcut / formatShortcut
// ---------------------------------------------------------------------------

describe('matchesShortcut', () => {
  it('matches modifier combinations exactly', () => {
    expect(matchesShortcut({ key: 'T', ctrlKey: true, shiftKey: true }, 'Ctrl+Shift+T')).toBe(true);
    expect(matchesShortcut({ key: 't', ctrlKey: true }, 'Ctrl+Shift+T')).toBe(false);
    expect(matchesShortcut({ key: 'T', ctrlKey: true, shiftKey: true, altKey: true }, 'Ctrl+Shift+T')).toBe(false);
    expect(matchesShortcut({ key: 't' }, 'Ctrl+Shift+T')).toBe(false);
    expect(matchesShortcut({ key: 't' }, 't')).toBe(true);
    expect(matchesShortcut({ key: 't', ctrlKey: true }, 't')).toBe(false);
  });

  it('treats Cmd as Ctrl', () => {
    expect(matchesShortcut({ key: 'z', metaKey: true }, 'Ctrl+Z')).toBe(true);
    expect(matchesShortcut({ key: 'Z', metaKey: true, shiftKey: true }, 'Ctrl+Shift+Z')).toBe(true);
  });

  it('matches named keys and aliases', () => {
    expect(matchesShortcut({ key: 'ArrowLeft', altKey: true }, 'Alt+Left')).toBe(true);
    expect(matchesShortcut({ key: 'ArrowRight', altKey: true }, 'Alt+Left')).toBe(false);
    expect(matchesShortcut({ key: 'Home' }, 'Home')).toBe(true);
    expect(matchesShortcut({ key: 'Home', shiftKey: true }, 'Home')).toBe(false);
    expect(matchesShortcut({ key: 'Home', shiftKey: true }, 'Shift+Home')).toBe(true);
    expect(matchesShortcut({ key: 'Escape' }, 'Esc')).toBe(true);
  });

  it('matches keys that need Shift to be typed', () => {
    // "?" is Shift+/ on a US layout: the spec must not demand a separate Shift.
    expect(matchesShortcut({ key: '?', code: 'Slash', shiftKey: true }, '?')).toBe(true);
    expect(matchesShortcut({ key: '?', code: 'Slash' }, '?')).toBe(true);
    expect(matchesShortcut({ key: '/', code: 'Slash' }, '?')).toBe(false);
    // Shift+1 arrives as "!" with code Digit1.
    expect(matchesShortcut({ key: '!', code: 'Digit1', shiftKey: true }, 'Shift+1')).toBe(true);
    expect(matchesShortcut({ key: '1', code: 'Digit1' }, 'Shift+1')).toBe(false);
    expect(matchesShortcut({ key: '@', code: 'Digit2', shiftKey: true }, 'Shift+2')).toBe(true);
  });

  it('uses the physical key under Alt (macOS turns Alt+A into a symbol)', () => {
    expect(matchesShortcut({ key: 'å', code: 'KeyA', altKey: true }, 'Alt+A')).toBe(true);
    expect(matchesShortcut({ key: 'H', code: 'KeyH', altKey: true, shiftKey: true }, 'Alt+Shift+H')).toBe(true);
  });

  it('never fires for AltGr, and rejects unparseable specs', () => {
    const e = { key: '?', ctrlKey: true, altKey: true, getModifierState: (k: string) => k === 'AltGraph' };
    expect(matchesShortcut(e, 'Ctrl+Alt+?')).toBe(false);
    expect(matchesShortcut({ key: 'a' }, '')).toBe(false);
    expect(parseShortcut('Hyper+A')).toBeNull();
    expect(parseShortcut('Ctrl++')?.key).toBe('+');
  });
});

describe('formatShortcut', () => {
  it('formats for Windows/Linux', () => {
    expect(formatShortcut('Ctrl+Shift+T', 'other')).toBe('Ctrl+Shift+T');
    expect(formatShortcut('Alt+Left', 'other')).toBe('Alt+Left');
    expect(formatShortcut('?', 'other')).toBe('?');
    expect(formatShortcut('g', 'other')).toBe('G');
    expect(formatShortcut('Delete', 'other')).toBe('Del');
  });

  it('formats for macOS with symbols', () => {
    expect(formatShortcut('Ctrl+Shift+T', 'mac')).toBe('⇧⌘T');
    expect(formatShortcut('Alt+Left', 'mac')).toBe('⌥←');
    expect(formatShortcut('Ctrl+K', 'mac')).toBe('⌘K');
    expect(formatShortcut('?', 'mac')).toBe('?');
  });
});

// ---------------------------------------------------------------------------
// Keymap
// ---------------------------------------------------------------------------

describe('keymap', () => {
  it('runs a registered shortcut on the host and stops it reaching window', () => {
    const { editor, host, calls } = makeEditor();
    const m = mountShortcuts(editor);
    const onWindow = vi.fn();
    window.addEventListener('keydown', onWindow);
    const ev = key({ key: 'r' });
    host.dispatchEvent(ev);
    expect(calls).toContain('tool:geo');
    expect(ev.defaultPrevented).toBe(true);
    expect(onWindow).not.toHaveBeenCalled();
    window.removeEventListener('keydown', onWindow);
    m.destroy();
  });

  it('is opt-in and host-scoped: nothing outside the host is touched', () => {
    const { editor, calls } = makeEditor();
    document.body.dispatchEvent(key({ key: 'r' }));
    expect(calls).toEqual([]);
    const m = mountShortcuts(editor);
    document.body.dispatchEvent(key({ key: 'r' }));
    expect(calls).toEqual([]);
    m.destroy();
  });

  it('ignores inputs, textareas, selects, contenteditable and the styles panel', () => {
    const { editor, host, calls } = makeEditor();
    const m = mountShortcuts(editor, { target: document });

    const input = document.createElement('input');
    const area = document.createElement('textarea');
    const select = document.createElement('select');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const inner = document.createElement('span');
    editable.appendChild(inner);
    const panel = document.createElement('div');
    panel.className = 'styles-panel';
    const button = document.createElement('button');
    panel.appendChild(button);
    host.append(input, area, select, editable, panel);

    for (const el of [input, area, select, editable, inner, button]) {
      const ev = key({ key: 'r' });
      el.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
      expect(isIgnoredTarget(el)).toBe(true);
    }
    expect(calls).toEqual([]);

    // The same key on the canvas itself does fire.
    host.dispatchEvent(key({ key: 'r' }));
    expect(calls).toContain('tool:geo');
    m.destroy();
  });

  it('lets a disabled command through untouched', () => {
    const { editor, host } = makeEditor();
    const m = mountShortcuts(editor);
    const ev = key({ key: 'Delete' }); // nothing selected
    host.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    m.destroy();
  });

  it('honours remaps, unbinds and persists them', () => {
    const { editor, host, calls } = makeEditor();
    const m = mountShortcuts(editor);

    expect(setShortcutOverride('tool.rect', 'x')).toEqual({ ok: true });
    host.dispatchEvent(key({ key: 'r' }));
    expect(calls).toEqual([]);
    host.dispatchEvent(key({ key: 'x' }));
    expect(calls).toContain('tool:geo');
    expect(JSON.parse(localStorage.getItem(SHORTCUT_STORAGE_KEY)!)).toEqual({ 'tool.rect': 'x' });

    // Survives a reload from storage.
    reloadShortcutOverrides();
    expect(effectiveShortcuts(getCommand('tool.rect')!)).toEqual(['x']);

    // Refuses to steal another command's key.
    const r = setShortcutOverride('tool.ellipse', 'v');
    expect(r.ok).toBe(false);
    if (!r.ok && r.reason === 'conflict') expect(r.with.id).toBe('tool.select');

    // Unbind and restore default.
    setShortcutOverride('tool.rect', null);
    expect(effectiveShortcuts(getCommand('tool.rect')!)).toEqual([]);
    setShortcutOverride('tool.rect', undefined);
    expect(effectiveShortcuts(getCommand('tool.rect')!)).toEqual(['r']);
    resetShortcutOverrides();
    m.destroy();
  });

  it('survives a localStorage that throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    reloadShortcutOverrides();
    expect(effectiveShortcuts(getCommand('tool.rect')!)).toEqual(['r']);
    expect(setShortcutOverride('tool.rect', 'x')).toEqual({ ok: true });
    expect(effectiveShortcuts(getCommand('tool.rect')!)).toEqual(['x']);
    spy.mockRestore();
    set.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Fuzzy matcher
// ---------------------------------------------------------------------------

describe('fuzzyMatch ranking', () => {
  const score = (q: string, t: string): number => fuzzyMatch(q, t)?.score ?? -Infinity;

  it('ranks prefix > word-start > substring > scattered subsequence', () => {
    const prefix = score('al', 'Align left');
    const word = score('al', 'Tidy: align'); // matches at a word start
    const substring = score('al', 'Zoom to selection'.replace('selection', 'canal')); // inside a word
    const scattered = score('al', 'Auto-layout diagram'); // a ... l, no contiguous "al"
    expect(prefix).toBeGreaterThan(word);
    expect(word).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(scattered);
    expect(scattered).toBeGreaterThan(0);
  });

  it('returns null when characters are missing or out of order', () => {
    expect(fuzzyMatch('xyz', 'Align left')).toBeNull();
    expect(fuzzyMatch('tl', 'Left')).toBeNull();
  });

  it('is case-insensitive and reports matched indices', () => {
    expect(fuzzyMatch('ALIGN', 'Align left')!.indices).toEqual([0, 1, 2, 3, 4]);
    expect(fuzzyMatch('adl', 'Align down left')!.indices).toHaveLength(3);
    expect(fuzzyMatch('', 'anything')).toEqual({ score: 0, indices: [] });
  });

  it('matches each word independently, in any order', () => {
    const m = fuzzyMatch('png export', 'Export as PNG');
    expect(m).not.toBeNull();
    expect(m!.indices).toEqual(expect.arrayContaining([0, 10, 11, 12]));
  });

  it('ranks a realistic command list sensibly', () => {
    const cmds = BUILTIN_COMMANDS;
    const titles = (q: string): string[] => rankCommands(q, cmds).map((m) => m.command.title);

    expect(titles('undo')[0]).toBe('Undo');
    expect(titles('zoom')[0]).toMatch(/^Zoom/);
    expect(titles('export')[0]).toMatch(/^Export as/);
    // Title match beats keyword match: "dark" is only a keyword, "Duplicate" is not a hit.
    expect(titles('dark')).toContain('Toggle light / dark theme');
    // Prefix beats substring.
    const r = titles('rect');
    expect(r[0]).toBe('Rectangle tool');
    // Subsequence still finds things.
    expect(titles('dgrm')).toContain('Auto-layout diagram');
    // Nothing for nonsense.
    expect(titles('qqqzzz')).toEqual([]);
  });

  it('keyword-only matches rank below title matches and highlight nothing', () => {
    const t = rankCommands('circle', BUILTIN_COMMANDS);
    expect(t[0]!.command.id).toBe('tool.ellipse');
    expect(t[0]!.indices).toEqual([]);
    const a = rankCommands('pen', BUILTIN_COMMANDS);
    expect(a[0]!.command.id).toBe('tool.draw');
  });
});

// ---------------------------------------------------------------------------
// Palette DOM
// ---------------------------------------------------------------------------

describe('command palette', () => {
  function setup() {
    const ctx = makeEditor();
    const palette = createCommandPalette(ctx.editor);
    const input = palette.element.querySelector<HTMLInputElement>('input')!;
    const rowsEl = (): HTMLElement[] => Array.from(palette.element.querySelectorAll<HTMLElement>('.palette-row'));
    const visibleRows = (): HTMLElement[] => rowsEl().filter((r) => !r.hidden);
    const type = (v: string): void => {
      input.value = v;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    return { ...ctx, palette, input, rowsEl, visibleRows, type };
  }

  it('is a labelled modal dialog with a combobox/listbox, inert while closed', () => {
    const { palette, input } = setup();
    const dialog = palette.element.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-label')).toBeTruthy();
    expect(input.getAttribute('role')).toBe('combobox');
    expect(palette.element.querySelector('[role="listbox"]')).not.toBeNull();
    expect(palette.element.hasAttribute('inert')).toBe(true);
    palette.open();
    expect(palette.element.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(palette.isOpen()).toBe(true);
  });

  it('filters in place without rebuilding or replacing any DOM node', () => {
    const { palette, rowsEl, visibleRows, type, store, selection } = setup();
    selection.set([addRect(store, 0), addRect(store, 80)]); // makes the Align commands runnable
    palette.open();
    const list = palette.element.querySelector('.palette-list');
    const before = rowsEl();
    const total = before.length;
    expect(total).toBe(getCommands().length);

    type('align');
    const after = rowsEl();
    expect(after).toHaveLength(total);
    after.forEach((el) => expect(before).toContain(el)); // the very same nodes, merely reordered
    expect(palette.element.querySelector('.palette-list')).toBe(list);

    const shown = visibleRows();
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(total);
    expect(shown[0]!.textContent).toMatch(/Align/);
    // Matched characters are highlighted.
    expect(shown[0]!.querySelector('mark')).not.toBeNull();

    type('');
    expect(visibleRows().length).toBe(total);
    rowsEl().forEach((el) => expect(before).toContain(el));
  });

  it('shows disabled commands greyed with the reason instead of hiding them', () => {
    const { palette, rowsEl } = setup();
    palette.open();
    const row = rowsEl().find((r) => r.textContent?.includes('Delete'))!;
    expect(row.hidden).toBe(false);
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.querySelector('.palette-reason')!.textContent).toBe('Select something first');
  });

  it('shows each shortcut and reflects selection changes on reopen', () => {
    const { palette, rowsEl, store, selection } = setup();
    palette.open();
    const undoRow = rowsEl().find((r) => r.querySelector('.palette-title')!.textContent === 'Undo')!;
    expect(undoRow.querySelectorAll('kbd').length).toBeGreaterThan(0);
    expect(undoRow.getAttribute('aria-disabled')).toBe('true');
    palette.close();

    selection.set([addRect(store)]);
    palette.open();
    expect(undoRow.getAttribute('aria-disabled')).toBe('false');
    const del = rowsEl().find((r) => r.textContent?.startsWith('Delete'))!;
    expect(del.getAttribute('aria-disabled')).toBe('false');
  });

  it('groups with headers when the query is empty and flattens when searching', () => {
    const { palette, type } = setup();
    palette.open();
    const heads = (): string[] =>
      Array.from(palette.element.querySelectorAll<HTMLElement>('.palette-group'))
        .filter((h) => !h.hidden)
        .map((h) => h.textContent!);
    expect(heads()).toEqual(expect.arrayContaining(['Tools', 'Edit', 'Tidy', 'View', 'Navigate', 'Board']));
    type('zoom');
    expect(heads()).toEqual([]);
  });

  it('shows recent commands first when the query is empty', async () => {
    const { palette, input, editor } = setup();
    palette.open();
    input.value = 'grid';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(key({ key: 'Enter' })); // runs view.background (first hit)
    expect(palette.isOpen()).toBe(false);
    expect(JSON.parse(localStorage.getItem('slate.palette.recent.v1')!)).toEqual(['view.background']);

    palette.open();
    const first = palette.element.querySelector<HTMLElement>('.palette-row:not([hidden])')!;
    expect(first.querySelector('.palette-title')!.textContent).toBe('Cycle background');
    const firstHeader = palette.element.querySelector<HTMLElement>('.palette-group:not([hidden])')!;
    expect(firstHeader.textContent).toBe('Recent');
    void editor;
  });

  it('navigates with arrows, runs on Enter and closes on Escape with focus restored', () => {
    const { palette, input, calls, host, type } = setup();
    host.focus();
    palette.open();
    type('tool');
    const active = (): string =>
      palette.element.querySelector('[aria-selected="true"]')!.querySelector('.palette-title')!.textContent!;
    const first = active();
    input.dispatchEvent(key({ key: 'ArrowDown' }));
    expect(active()).not.toBe(first);
    input.dispatchEvent(key({ key: 'ArrowUp' }));
    expect(active()).toBe(first);
    expect(input.getAttribute('aria-activedescendant')).toBe(
      palette.element.querySelector('[aria-selected="true"]')!.id
    );

    input.dispatchEvent(key({ key: 'Escape' }));
    expect(palette.isOpen()).toBe(false);
    expect(document.activeElement).toBe(host);

    palette.open();
    type('rectangle');
    input.dispatchEvent(key({ key: 'Enter' }));
    expect(calls).toContain('tool:geo');
    expect(palette.isOpen()).toBe(false);
    expect(document.activeElement).toBe(host);
  });

  it('keeps keys inside the overlay from reaching window listeners', () => {
    const { palette, input } = setup();
    palette.open();
    const onWindow = vi.fn();
    window.addEventListener('keydown', onWindow);
    input.dispatchEvent(key({ key: 'Escape' }));
    expect(onWindow).not.toHaveBeenCalled();
    window.removeEventListener('keydown', onWindow);
  });

  it('traps Tab inside the dialog', () => {
    const { palette, input } = setup();
    palette.open();
    const ev = key({ key: 'Tab' });
    input.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it('explains instead of running a disabled command', () => {
    const { palette, input, toasts, type } = setup();
    palette.open();
    type('delete');
    input.dispatchEvent(key({ key: 'Enter' }));
    expect(palette.isOpen()).toBe(true);
    expect(toasts.join(' ')).toMatch(/Select something first/);
  });

  it('picks up commands registered after it was built', () => {
    const { palette, rowsEl } = setup();
    palette.open();
    palette.close();
    const off = registerCommand({ id: 'test.late', title: 'Late arrival', enabled: () => true, run: () => {} });
    palette.open();
    expect(rowsEl().some((r) => r.textContent?.includes('Late arrival'))).toBe(true);
    off();
    palette.close();
    palette.open();
    expect(rowsEl().some((r) => r.textContent?.includes('Late arrival'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Cheat-sheet
// ---------------------------------------------------------------------------

describe('cheat sheet', () => {
  it('is generated from the registry, by group, and only lists bound commands', () => {
    const { editor } = makeEditor();
    const sheet = createCheatSheet(editor);
    sheet.open();
    const text = sheet.element.textContent!;
    const groups = shortcutsByGroup();
    expect(groups.map((g) => g.group)).toEqual(expect.arrayContaining(['Tools', 'Edit', 'Tidy', 'View']));
    for (const { commands } of groups) for (const c of commands) expect(text).toContain(c.title);
    // Unbound commands (e.g. Dive into frame) do not appear.
    expect(text).not.toContain('Dive into frame');
    const dialog = sheet.element.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
  });

  it('reflects remaps and closes on Escape, restoring focus', () => {
    const { editor, host } = makeEditor();
    const sheet = createCheatSheet(editor);
    host.focus();
    setShortcutOverride('tool.rect', 'x');
    sheet.open();
    const row = Array.from(sheet.element.querySelectorAll('dt')).find((d) => d.textContent === 'Rectangle tool')!;
    expect(row.nextElementSibling!.textContent).toBe('X');
    sheet.element.querySelector('.cheat-close')!.dispatchEvent(key({ key: 'Escape' }));
    expect(sheet.isOpen()).toBe(false);
    expect(document.activeElement).toBe(host);
    resetShortcutOverrides();
  });
});
