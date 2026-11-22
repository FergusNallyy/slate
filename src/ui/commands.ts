/**
 * The command registry: the ONE place an action in Slate is defined.
 *
 * The palette, the keymap, the `?` cheat-sheet, the context menu and the top
 * bar all read from here. A shortcut and a menu item can therefore never
 * disagree about what they do, because there is only one `run`.
 *
 * Contract: `enabled(editor)` and `run(editor)` take only the Editor. Things
 * an Editor cannot do (set the geo tool's kind, create/open a board, save a
 * file) go through `setCommandHost`, which the host app fills in; a command
 * that needs a missing capability reports itself disabled with a reason.
 */

import type { BackgroundStyle, GeoKind, Shape, ShapeId } from '@/core/types';
import type { Editor } from '@/editor';
import { scaleOf } from '@/core/camera';
import { runTidy, TIDY_MENU, type TidyMenuItem } from '@/layout/live-tidy';
import {
  copyPngToClipboard,
  exportJson,
  exportPng,
  exportSvg,
  suggestFileName,
  type ExportScope,
} from '@/io/export';
import { deleteShapes, duplicateShapes, translatePatch } from '@/tools/select';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CommandGroup = 'Tools' | 'Edit' | 'Tidy' | 'View' | 'Board' | 'Navigate';

/** Display order of groups in the palette and the cheat-sheet. */
export const GROUP_ORDER: readonly CommandGroup[] = ['Tools', 'Edit', 'Tidy', 'View', 'Navigate', 'Board'];

export interface Command {
  /** Stable, dotted, unique: `tool.rect`, `edit.undo`, `tidy.align.left`. */
  id: string;
  title: string;
  group?: CommandGroup;
  /** Extra words the fuzzy search should hit (synonyms, old names). */
  keywords?: readonly string[];
  /** Default shortcut, e.g. "Ctrl+Shift+T", "Alt+Left", "?". */
  shortcut?: string;
  /** Further default shortcuts that do the same thing (e.g. Backspace). */
  altShortcuts?: readonly string[];
  /** Why the command is unavailable when `enabled` is false. Shown in the palette. */
  reason?: string | ((editor: Editor) => string);
  /** When true the keymap does not stop the key event reaching other listeners. */
  passthrough?: boolean;
  enabled(editor: Editor): boolean;
  run(editor: Editor): void | Promise<void>;
}

/** Capabilities only the host application can provide. All optional. */
export interface CommandHost {
  /** Select which geometric shape the geo tool draws. */
  setGeoKind?(kind: GeoKind): void;
  newBoard?(): void | Promise<void>;
  openBoardLibrary?(): void | Promise<void>;
  /** Persist an export. Defaults to a browser download. */
  saveFile?(blob: Blob, fileName: string): void | Promise<void>;
  openPalette?(): void;
  openCheatSheet?(): void;
}

let host: CommandHost = {};

/** Merge host capabilities. Returns a function that removes exactly what this call added. */
export function setCommandHost(partial: CommandHost): () => void {
  const prev = host;
  host = { ...host, ...partial };
  const mine = host;
  return () => {
    if (host === mine) host = prev;
  };
}

export function getCommandHost(): Readonly<CommandHost> {
  return host;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BG_CYCLE: BackgroundStyle['kind'][] = ['dots', 'grid', 'lines', 'iso', 'none'];
const hasSelection = (e: Editor): boolean => e.selection.ids.length > 0;
const hasShapes = (e: Editor): boolean => e.store.ordered().length > 0;

function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function saveFile(blob: Blob, name: string): Promise<void> {
  await (host.saveFile ?? downloadBlob)(blob, name);
}

function exportScope(editor: Editor): ExportScope {
  const ids = editor.selection.ids;
  return ids.length > 0 ? { kind: 'selection', ids } : { kind: 'board' };
}

function exportCommon(editor: Editor) {
  return {
    doc: editor.store.doc,
    pageId: editor.store.page.id,
    scope: exportScope(editor),
    theme: editor.theme.resolve,
    dark: editor.theme.effective === 'dark',
    padding: 24,
    background: { kind: 'canvas' } as const,
  };
}

async function guarded(editor: Editor, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    editor.toast(err instanceof Error ? err.message : String(err));
  }
}

// -- clipboard (in-app; shapes, not the system clipboard) --------------------

interface ClipEntry {
  shapes: Shape[];
  roots: ShapeId[];
  pastes: number;
}
let clip: ClipEntry | null = null;

export function hasClipboard(): boolean {
  return clip !== null && clip.shapes.length > 0;
}

/** Test hook: forget the in-app clipboard. */
export function clearClipboard(): void {
  clip = null;
}

function copySelection(editor: Editor): boolean {
  const { store, selection } = editor;
  const set = new Set<ShapeId>();
  for (const id of selection.ids) for (const s of store.withDescendants(id)) set.add(s.id);
  if (set.size === 0) return false;
  const shapes = store
    .ordered()
    .filter((s) => set.has(s.id))
    .map((s) => structuredClone(s) as Shape);
  const roots = selection.ids.filter((id) => {
    const p = store.get(id)?.parent ?? null;
    return p === null || !set.has(p);
  });
  clip = { shapes, roots: [...roots], pastes: 0 };
  return true;
}

function pasteClipboard(editor: Editor): void {
  if (!clip) return;
  const { store } = editor;
  const entry = clip;
  const off = 16 * ++entry.pastes;
  const byId = new Map(entry.shapes.map((s) => [s.id, s] as const));
  const depth = (s: Shape): number => {
    let d = 0;
    let p = s.parent;
    while (p !== null && byId.has(p)) {
      d++;
      p = byId.get(p)!.parent;
    }
    return d;
  };
  const ordered = entry.shapes
    .map((s, i) => ({ s, i, d: depth(s) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map((e) => e.s);

  const map = new Map<ShapeId, ShapeId>();
  store.transact('Paste', (tx) => {
    for (const s of ordered) {
      const clone = structuredClone(s) as Partial<Shape> & { type: Shape['type'] };
      delete clone.id;
      delete clone.index;
      Object.assign(clone, translatePatch(s, off, off));
      clone.parent = s.parent !== null ? (map.get(s.parent) ?? (store.get(s.parent) ? s.parent : null)) : null;
      map.set(s.id, tx.add(clone).id);
    }
    for (const s of ordered) {
      if (s.type !== 'arrow') continue;
      const nid = map.get(s.id);
      if (!nid) continue;
      const fix: Record<string, unknown> = {};
      for (const key of ['start', 'end'] as const) {
        const t = s[key];
        if (t.kind === 'bound' && map.has(t.shape)) fix[key] = { ...t, shape: map.get(t.shape) as ShapeId };
      }
      if (Object.keys(fix).length) tx.update(nid, fix as Partial<Shape>);
    }
  });
  const created = entry.roots.map((id) => map.get(id)).filter((id): id is ShapeId => id !== undefined);
  if (created.length) editor.selection.set(created);
}

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

const always = (): boolean => true;

interface ToolDef {
  id: string;
  title: string;
  key: string;
  tool: Parameters<Editor['setTool']>[0];
  geo?: GeoKind;
  keywords?: string[];
}

const TOOL_DEFS: ToolDef[] = [
  { id: 'tool.select', title: 'Select tool', key: 'v', tool: 'select', keywords: ['pointer', 'move', 'cursor'] },
  { id: 'tool.hand', title: 'Pan tool', key: 'h', tool: 'hand', keywords: ['hand', 'move canvas', 'drag'] },
  { id: 'tool.draw', title: 'Pen tool', key: 'p', tool: 'draw', keywords: ['draw', 'ink', 'pencil', 'freehand'] },
  { id: 'tool.highlighter', title: 'Highlighter tool', key: 'i', tool: 'highlighter', keywords: ['marker'] },
  { id: 'tool.eraser', title: 'Eraser tool', key: 'e', tool: 'eraser', keywords: ['rubber', 'remove'] },
  { id: 'tool.rect', title: 'Rectangle tool', key: 'r', tool: 'geo', geo: 'rect', keywords: ['box', 'square', 'shape'] },
  { id: 'tool.ellipse', title: 'Ellipse tool', key: 'o', tool: 'geo', geo: 'ellipse', keywords: ['circle', 'oval', 'shape'] },
  { id: 'tool.diamond', title: 'Diamond tool', key: 'd', tool: 'geo', geo: 'diamond', keywords: ['rhombus', 'decision', 'shape'] },
  { id: 'tool.arrow', title: 'Arrow tool', key: 'a', tool: 'arrow', keywords: ['connector', 'line'] },
  { id: 'tool.text', title: 'Text tool', key: 't', tool: 'text', keywords: ['type', 'label'] },
  { id: 'tool.note', title: 'Sticky note tool', key: 'n', tool: 'note', keywords: ['post-it'] },
  { id: 'tool.frame', title: 'Frame tool', key: 'f', tool: 'frame', keywords: ['group', 'section', 'artboard'] },
  { id: 'tool.image', title: 'Image tool', key: 'u', tool: 'image', keywords: ['picture', 'photo', 'upload'] },
  { id: 'tool.laser', title: 'Laser pointer', key: 'l', tool: 'laser', keywords: ['present', 'point'] },
  { id: 'tool.measure', title: 'Measure tool', key: 'm', tool: 'measure', keywords: ['ruler', 'distance'] },
  { id: 'tool.eyedropper', title: 'Pick style', key: 'c', tool: 'eyedropper', keywords: ['eyedropper', 'copy style', 'colour'] },
];

function toolCommands(): Command[] {
  return TOOL_DEFS.map((d) => ({
    id: d.id,
    title: d.title,
    group: 'Tools' as const,
    ...(d.keywords ? { keywords: d.keywords } : {}),
    shortcut: d.key,
    enabled: always,
    run(editor: Editor) {
      if (d.geo) host.setGeoKind?.(d.geo);
      editor.setTool(d.tool);
    },
  }));
}

function editCommands(): Command[] {
  const needSel = 'Select something first';
  return [
    {
      id: 'edit.undo',
      title: 'Undo',
      group: 'Edit',
      shortcut: 'Ctrl+Z',
      reason: 'Nothing to undo',
      enabled: (e) => e.history.canUndo(),
      run(e) {
        e.undo();
        e.renderer.invalidate('all');
      },
    },
    {
      id: 'edit.redo',
      title: 'Redo',
      group: 'Edit',
      shortcut: 'Ctrl+Shift+Z',
      altShortcuts: ['Ctrl+Y'],
      reason: 'Nothing to redo',
      enabled: (e) => e.history.canRedo(),
      run(e) {
        e.redo();
        e.renderer.invalidate('all');
      },
    },
    {
      id: 'edit.cut',
      title: 'Cut',
      group: 'Edit',
      shortcut: 'Ctrl+X',
      reason: needSel,
      enabled: hasSelection,
      run(e) {
        if (!copySelection(e)) return;
        deleteShapes(e.store, e.selection.ids);
        e.selection.clear();
      },
    },
    {
      id: 'edit.copy',
      title: 'Copy',
      group: 'Edit',
      shortcut: 'Ctrl+C',
      reason: needSel,
      enabled: hasSelection,
      run(e) {
        if (copySelection(e)) e.toast('Copied');
      },
    },
    {
      id: 'edit.paste',
      title: 'Paste',
      group: 'Edit',
      shortcut: 'Ctrl+V',
      reason: 'Copy something first',
      enabled: () => hasClipboard(),
      run: pasteClipboard,
    },
    {
      id: 'edit.duplicate',
      title: 'Duplicate',
      group: 'Edit',
      shortcut: 'Ctrl+D',
      keywords: ['clone'],
      reason: needSel,
      enabled: hasSelection,
      run(e) {
        const ids = e.selection.shapes.filter((s) => !s.locked).map((s) => s.id);
        const created = duplicateShapes(e.store, ids, { x: 16, y: 16 });
        if (created.length) e.selection.set(created);
      },
    },
    {
      id: 'edit.delete',
      title: 'Delete',
      group: 'Edit',
      shortcut: 'Delete',
      altShortcuts: ['Backspace'],
      keywords: ['remove', 'trash'],
      reason: needSel,
      enabled: hasSelection,
      run(e) {
        deleteShapes(e.store, e.selection.ids);
        e.selection.clear();
      },
    },
    {
      id: 'edit.selectAll',
      title: 'Select all',
      group: 'Edit',
      shortcut: 'Ctrl+A',
      reason: 'The board is empty',
      enabled: hasShapes,
      run: (e) => e.selection.selectAll(),
    },
  ];
}

/** `{kind:'align', edge:'left'}` -> `tidy.align.left`. Stable across label edits. */
export function tidyCommandId(op: TidyMenuItem['op']): string {
  const o = op as unknown as Record<string, unknown>;
  const parts = [o.kind, o.strategy, o.edge, o.axis, o.dim].filter((v) => typeof v === 'string');
  return `tidy.${parts.join('.')}`;
}

function tidyCommands(): Command[] {
  return TIDY_MENU.map((item) => ({
    id: tidyCommandId(item.op),
    title: item.label,
    group: 'Tidy' as const,
    keywords: ['align', 'layout', 'arrange', 'distribute', 'organise', 'organize'],
    ...(item.shortcut ? { shortcut: item.shortcut } : {}),
    reason: (e: Editor) => `Select at least ${item.minSelection} shapes (${e.selection.ids.length} selected)`,
    enabled: (e: Editor) => e.selection.ids.length >= item.minSelection,
    run(e: Editor) {
      runTidy(e, item.op);
    },
  }));
}

function viewCommands(): Command[] {
  const zoomBy = (e: Editor, f: number): void => e.zoomTo(scaleOf(e.camera) * f);
  return [
    { id: 'view.fit', title: 'Zoom to fit', group: 'View', shortcut: 'Shift+1', keywords: ['everything', 'all'], enabled: always, run: (e) => e.zoomToFit() },
    {
      id: 'view.selection',
      title: 'Zoom to selection',
      group: 'View',
      shortcut: 'Shift+2',
      reason: 'Select something first',
      enabled: hasSelection,
      run: (e) => e.zoomToSelection(),
    },
    { id: 'view.reset', title: 'Reset zoom to 100%', group: 'View', shortcut: 'Shift+0', keywords: ['actual size', '1:1'], enabled: always, run: (e) => e.resetZoom() },
    { id: 'view.zoomIn', title: 'Zoom in', group: 'View', shortcut: 'Ctrl+=', enabled: always, run: (e) => zoomBy(e, 1.25) },
    { id: 'view.zoomOut', title: 'Zoom out', group: 'View', shortcut: 'Ctrl+-', enabled: always, run: (e) => zoomBy(e, 0.8) },
    {
      id: 'view.background',
      title: 'Cycle background',
      group: 'View',
      shortcut: 'g',
      keywords: ['grid', 'dots', 'lines', 'isometric', 'paper'],
      enabled: always,
      run(e) {
        const bg = e.store.page.background;
        const next = BG_CYCLE[(BG_CYCLE.indexOf(bg.kind) + 1) % BG_CYCLE.length]!;
        e.store.setBackground({ ...bg, kind: next });
        e.renderer.invalidate('all');
      },
    },
    {
      id: 'view.theme',
      title: 'Toggle light / dark theme',
      group: 'View',
      shortcut: 'k',
      keywords: ['dark mode', 'light mode', 'appearance'],
      enabled: always,
      run: (e) => e.theme.setMode(e.theme.effective === 'dark' ? 'light' : 'dark'),
    },
    {
      id: 'view.palette',
      title: 'Command palette',
      group: 'View',
      shortcut: 'Ctrl+K',
      keywords: ['search', 'commands', 'actions'],
      reason: 'The command palette is not mounted',
      enabled: () => host.openPalette !== undefined,
      run: () => host.openPalette?.(),
    },
    {
      id: 'view.shortcuts',
      title: 'Keyboard shortcuts',
      group: 'View',
      shortcut: '?',
      keywords: ['help', 'cheat sheet', 'keys', 'hotkeys'],
      reason: 'The shortcut sheet is not mounted',
      enabled: () => host.openCheatSheet !== undefined,
      run: () => host.openCheatSheet?.(),
    },
  ];
}

function navCommands(): Command[] {
  const singleFrame = (e: Editor): boolean =>
    e.selection.ids.length === 1 && e.selection.shapes[0]?.type === 'frame';
  return [
    { id: 'nav.back', title: 'Back', group: 'Navigate', shortcut: 'Alt+Left', keywords: ['previous view'], reason: 'No earlier view to return to', enabled: (e) => e.canGoBack(), run: (e) => e.goBack() },
    { id: 'nav.forward', title: 'Forward', group: 'Navigate', shortcut: 'Alt+Right', keywords: ['next view'], reason: 'No later view to go to', enabled: (e) => e.canGoForward(), run: (e) => e.goForward() },
    { id: 'nav.findWork', title: 'Find my work', group: 'Navigate', shortcut: 'Home', keywords: ['lost', 'nearest', 'fly'], reason: 'The board is empty', enabled: hasShapes, run: (e) => void e.findNearestWork() },
    { id: 'nav.nextCluster', title: 'Next cluster', group: 'Navigate', shortcut: 'Shift+Home', keywords: ['tour', 'skip', 'elsewhere'], reason: 'The board is empty', enabled: hasShapes, run: (e) => void e.findNearestWork({ skipVisible: true }) },
    {
      id: 'nav.dive',
      title: 'Dive into frame',
      group: 'Navigate',
      keywords: ['enter', 'open frame'],
      reason: 'Select a single frame',
      enabled: singleFrame,
      run(e) {
        const s = e.selection.shapes[0];
        if (s) e.diveInto(s.id);
      },
    },
    {
      id: 'nav.pop',
      title: 'Pop out of frame',
      group: 'Navigate',
      shortcut: 'Escape',
      keywords: ['exit', 'leave', 'up a level'],
      passthrough: true,
      reason: 'Already at the top level',
      enabled: (e) => e.nav.length > 1,
      run: (e) => e.popLevel(),
    },
  ];
}

function boardCommands(): Command[] {
  const empty = 'The board is empty';
  return [
    {
      id: 'board.new',
      title: 'New board',
      group: 'Board',
      keywords: ['create'],
      reason: 'Not available here',
      enabled: () => host.newBoard !== undefined,
      run: () => host.newBoard?.(),
    },
    {
      id: 'board.open',
      title: 'Open board…',
      group: 'Board',
      shortcut: 'Ctrl+O',
      keywords: ['library', 'gallery', 'switch'],
      reason: 'Not available here',
      enabled: () => host.openBoardLibrary !== undefined,
      run: () => host.openBoardLibrary?.(),
    },
    {
      id: 'board.exportPng',
      title: 'Export as PNG',
      group: 'Board',
      keywords: ['image', 'save', 'picture'],
      reason: empty,
      enabled: hasShapes,
      run: (e) =>
        guarded(e, async () => {
          const r = await exportPng({ ...exportCommon(e), scale: 2 });
          await saveFile(r.blob, suggestFileName(e.store.doc, 'png', exportScope(e)));
        }),
    },
    {
      id: 'board.exportSvg',
      title: 'Export as SVG',
      group: 'Board',
      keywords: ['vector', 'save'],
      reason: empty,
      enabled: hasShapes,
      run: (e) =>
        guarded(e, async () => {
          const r = await exportSvg(exportCommon(e));
          await saveFile(r.blob, suggestFileName(e.store.doc, 'svg', exportScope(e)));
        }),
    },
    {
      id: 'board.exportJson',
      title: 'Export as JSON',
      group: 'Board',
      keywords: ['data', 'backup', 'save', 'file'],
      enabled: always,
      run: (e) =>
        guarded(e, async () => {
          await saveFile(exportJson(e.store.doc), suggestFileName(e.store.doc, 'json'));
        }),
    },
    {
      id: 'board.copyPng',
      title: 'Copy as PNG',
      group: 'Board',
      keywords: ['clipboard', 'image'],
      reason: empty,
      enabled: hasShapes,
      run: (e) =>
        guarded(e, async () => {
          const r = await exportPng({ ...exportCommon(e), scale: 2 });
          await copyPngToClipboard(r.blob);
          e.toast('Copied as PNG');
        }),
    },
  ];
}

export function createBuiltinCommands(): Command[] {
  return [
    ...toolCommands(),
    ...editCommands(),
    ...tidyCommands(),
    ...viewCommands(),
    ...navCommands(),
    ...boardCommands(),
  ];
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const registry = new Map<string, Command>();
const listeners = new Set<() => void>();
let snapshot: readonly Command[] | null = null;

function changed(): void {
  snapshot = null;
  for (const fn of Array.from(listeners)) fn();
}

/** Every command this module defines. Exposed so tests can audit it. */
export const BUILTIN_COMMANDS: readonly Command[] = createBuiltinCommands();
for (const c of BUILTIN_COMMANDS) registry.set(c.id, c);

/** All registered commands, in registration order. Stable identity until the registry changes. */
export function getCommands(): readonly Command[] {
  return (snapshot ??= Array.from(registry.values()));
}

export function getCommand(id: string): Command | undefined {
  return registry.get(id);
}

/** Add a host-specific command. Throws on a duplicate id. Returns an unregister function. */
export function registerCommand(cmd: Command): () => void {
  if (registry.has(cmd.id)) throw new Error(`Command "${cmd.id}" is already registered`);
  registry.set(cmd.id, cmd);
  changed();
  return () => {
    if (registry.get(cmd.id) === cmd) {
      registry.delete(cmd.id);
      changed();
    }
  };
}

export function subscribeCommands(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** `enabled` can throw on a half-torn-down editor; treat that as disabled. */
export function isCommandEnabled(cmd: Command, editor: Editor): boolean {
  try {
    return cmd.enabled(editor);
  } catch {
    return false;
  }
}

/** Null when enabled, otherwise a short human reason. */
export function commandDisabledReason(cmd: Command, editor: Editor): string | null {
  if (isCommandEnabled(cmd, editor)) return null;
  const r = cmd.reason;
  try {
    return (typeof r === 'function' ? r(editor) : r) ?? 'Not available right now';
  } catch {
    return 'Not available right now';
  }
}

/** Run by id if it exists and is enabled. Returns whether it ran. */
export async function runCommand(id: string, editor: Editor): Promise<boolean> {
  const cmd = registry.get(id);
  if (!cmd || !isCommandEnabled(cmd, editor)) return false;
  await cmd.run(editor);
  return true;
}
