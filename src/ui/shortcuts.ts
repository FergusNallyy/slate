/**
 * The keymap. Reads shortcuts from the command registry and binds them to a
 * HOST ELEMENT (default: `editor.host`), never to `window` unconditionally,
 * because Slate is also embedded in an app that owns the rest of the keyboard.
 * Nothing here runs until `mountShortcuts` is called.
 *
 * Everything decidable without a DOM event is pure and exported:
 * `parseShortcut`, `matchesShortcut`, `formatShortcut`.
 */

import type { Editor } from '@/editor';
import { getCommands, isCommandEnabled, subscribeCommands, type Command } from './commands';

// ---------------------------------------------------------------------------
// Parsing / matching / formatting (pure)
// ---------------------------------------------------------------------------

export interface ShortcutSpec {
  /** Ctrl on Windows/Linux, Cmd on macOS — either satisfies it. */
  mod: boolean;
  alt: boolean;
  shift: boolean;
  /** Canonical key: lower-case letter/digit/symbol, or a name like `arrowleft`, `home`, `escape`. */
  key: string;
}

/** The slice of KeyboardEvent we read, so tests need no DOM. */
export interface KeyEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  getModifierState?(k: string): boolean;
}

const KEY_ALIASES: Record<string, string> = {
  left: 'arrowleft',
  right: 'arrowright',
  up: 'arrowup',
  down: 'arrowdown',
  esc: 'escape',
  del: 'delete',
  return: 'enter',
  space: ' ',
  spacebar: ' ',
  plus: '+',
};

function canonicalKey(k: string): string {
  const lower = k.toLowerCase();
  return KEY_ALIASES[lower] ?? lower;
}

/** Parse "Ctrl+Shift+T", "Alt+Left", "?", "Ctrl++". Null when empty/unparseable. */
export function parseShortcut(input: string): ShortcutSpec | null {
  const s = input.trim();
  if (!s) return null;
  let keyPart: string;
  let mods: string[];
  if (s === '+') {
    keyPart = '+';
    mods = [];
  } else if (s.endsWith('++')) {
    keyPart = '+';
    mods = s.slice(0, -2).split('+').filter(Boolean);
  } else {
    const tokens = s.split('+').map((t) => t.trim());
    keyPart = tokens.pop() ?? '';
    mods = tokens.filter(Boolean);
  }
  if (!keyPart) return null;
  const spec: ShortcutSpec = { mod: false, alt: false, shift: false, key: canonicalKey(keyPart) };
  for (const m of mods) {
    switch (m.toLowerCase()) {
      case 'ctrl':
      case 'control':
      case 'cmd':
      case 'command':
      case 'meta':
      case 'mod':
        spec.mod = true;
        break;
      case 'alt':
      case 'option':
      case 'opt':
        spec.alt = true;
        break;
      case 'shift':
        spec.shift = true;
        break;
      default:
        return null;
    }
  }
  return spec;
}

/** Shift is part of the character itself for these (`?`, `!`, `+`), so it is not compared. */
function shiftIsImplied(key: string): boolean {
  return key.length === 1 && !/[a-z0-9 ]/.test(key);
}

/** What the user means by this event, independent of Shift/Alt layout mangling. */
function eventKey(e: KeyEventLike): string {
  const code = e.code ?? '';
  // Alt turns letters into symbols on macOS; Shift turns digits into symbols
  // everywhere. The physical key is the honest answer in both cases.
  if (e.altKey && /^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if ((e.shiftKey || e.altKey) && /^Digit[0-9]$/.test(code)) return code.slice(5);
  return canonicalKey(e.key);
}

/** Does this keyboard event trigger this shortcut? */
export function matchesShortcut(e: KeyEventLike, spec: string | ShortcutSpec): boolean {
  const s = typeof spec === 'string' ? parseShortcut(spec) : spec;
  if (!s) return false;
  // AltGr reports ctrl+alt on Windows and types a character; never a shortcut.
  if (e.getModifierState?.('AltGraph')) return false;
  if (s.mod !== Boolean(e.ctrlKey || e.metaKey)) return false;
  if (s.alt !== Boolean(e.altKey)) return false;
  if (!shiftIsImplied(s.key) && s.shift !== Boolean(e.shiftKey)) return false;
  return eventKey(e) === s.key;
}

export type Platform = 'mac' | 'other';

export function detectPlatform(): Platform {
  try {
    const nav = globalThis.navigator as (Navigator & { userAgentData?: { platform?: string } }) | undefined;
    const p = nav?.userAgentData?.platform ?? nav?.platform ?? '';
    return /mac|iphone|ipad|ipod/i.test(p) ? 'mac' : 'other';
  } catch {
    return 'other';
  }
}

const MAC_KEYS: Record<string, string> = {
  arrowleft: '←',
  arrowright: '→',
  arrowup: '↑',
  arrowdown: '↓',
  escape: 'Esc',
  delete: '⌦',
  backspace: '⌫',
  enter: '↵',
  ' ': 'Space',
};
const OTHER_KEYS: Record<string, string> = {
  arrowleft: 'Left',
  arrowright: 'Right',
  arrowup: 'Up',
  arrowdown: 'Down',
  escape: 'Esc',
  delete: 'Del',
  backspace: 'Backspace',
  enter: 'Enter',
  ' ': 'Space',
};

/** Display pieces, one per keycap: ['Ctrl','Shift','T'] or ['⇧','⌘','T']. */
export function formatShortcutParts(input: string, platform: Platform = detectPlatform()): string[] {
  const spec = parseShortcut(input);
  if (!spec) return [];
  const names = platform === 'mac' ? MAC_KEYS : OTHER_KEYS;
  const key = names[spec.key] ?? (spec.key.length === 1 ? spec.key.toUpperCase() : capitalise(spec.key));
  const parts: string[] = [];
  if (platform === 'mac') {
    if (spec.alt) parts.push('⌥');
    if (spec.shift) parts.push('⇧');
    if (spec.mod) parts.push('⌘');
  } else {
    if (spec.mod) parts.push('Ctrl');
    if (spec.alt) parts.push('Alt');
    if (spec.shift) parts.push('Shift');
  }
  parts.push(key);
  return parts;
}

/** "Ctrl+Shift+T" on Windows/Linux, "⇧⌘T" on macOS. */
export function formatShortcut(input: string, platform: Platform = detectPlatform()): string {
  return formatShortcutParts(input, platform).join(platform === 'mac' ? '' : '+');
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------------------------------------------------------------------------
// Event filtering
// ---------------------------------------------------------------------------

/**
 * Targets the keymap must leave alone: text entry, the styles panel (typing a
 * hex value must not switch tools) and our own overlays.
 */
export function isIgnoredTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  if (typeof el.closest !== 'function') return false;
  return (
    el.closest('[contenteditable]:not([contenteditable="false"])') !== null ||
    el.closest('.styles-panel, .palette-surface') !== null
  );
}

// ---------------------------------------------------------------------------
// Overrides (remapping), persisted
// ---------------------------------------------------------------------------

export const SHORTCUT_STORAGE_KEY = 'slate.shortcuts.v1';

/** commandId -> shortcut string, or null to unbind. Replaces ALL default shortcuts of that command. */
export type ShortcutOverrides = Record<string, string | null>;

let overrides: ShortcutOverrides | null = null;
let version = 0;
const keymapListeners = new Set<() => void>();

function readStorage(): ShortcutOverrides {
  try {
    const raw = globalThis.localStorage?.getItem(SHORTCUT_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: ShortcutOverrides = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === null || (typeof v === 'string' && parseShortcut(v))) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeStorage(o: ShortcutOverrides): void {
  try {
    globalThis.localStorage?.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(o));
  } catch {
    // Restricted context: the remap still works for this session.
  }
}

function notifyKeymap(): void {
  version++;
  for (const fn of Array.from(keymapListeners)) fn();
}

export function getShortcutOverrides(): Readonly<ShortcutOverrides> {
  return (overrides ??= readStorage());
}

/** Re-read from storage (tests; also after another tab wrote). */
export function reloadShortcutOverrides(): void {
  overrides = null;
  notifyKeymap();
}

/** Bumps whenever overrides change; lets views know to re-render keycaps. */
export function getShortcutVersion(): number {
  return version;
}

export function subscribeShortcuts(fn: () => void): () => void {
  keymapListeners.add(fn);
  return () => keymapListeners.delete(fn);
}

/** Every shortcut currently bound to `cmd`: its override if any, else its defaults. */
export function effectiveShortcuts(cmd: Command): string[] {
  const o = getShortcutOverrides();
  if (Object.prototype.hasOwnProperty.call(o, cmd.id)) {
    const v = o[cmd.id];
    return v ? [v] : [];
  }
  return [...(cmd.shortcut ? [cmd.shortcut] : []), ...(cmd.altShortcuts ?? [])];
}

/** The one shown in the UI. */
export function primaryShortcut(cmd: Command): string | undefined {
  return effectiveShortcuts(cmd)[0];
}

/** Another command that already uses `spec`, if any. */
export function findShortcutConflict(
  spec: string,
  exceptId: string,
  commands: readonly Command[] = getCommands()
): Command | undefined {
  const want = parseShortcut(spec);
  if (!want) return undefined;
  return commands.find(
    (c) =>
      c.id !== exceptId &&
      effectiveShortcuts(c).some((s) => {
        const have = parseShortcut(s);
        return have && have.mod === want.mod && have.alt === want.alt && have.shift === want.shift && have.key === want.key;
      })
  );
}

export type OverrideResult = { ok: true } | { ok: false; reason: 'invalid' } | { ok: false; reason: 'conflict'; with: Command };

/** Remap (string), unbind (null) or restore the default (undefined). Refuses conflicts. */
export function setShortcutOverride(id: string, spec: string | null | undefined): OverrideResult {
  const next = { ...getShortcutOverrides() };
  if (spec === undefined) {
    delete next[id];
  } else if (spec === null) {
    next[id] = null;
  } else {
    if (!parseShortcut(spec)) return { ok: false, reason: 'invalid' };
    const clash = findShortcutConflict(spec, id);
    if (clash) return { ok: false, reason: 'conflict', with: clash };
    next[id] = spec;
  }
  overrides = next;
  writeStorage(next);
  notifyKeymap();
  return { ok: true };
}

export function resetShortcutOverrides(): void {
  overrides = {};
  writeStorage({});
  notifyKeymap();
}

// ---------------------------------------------------------------------------
// Binding
// ---------------------------------------------------------------------------

export interface MountShortcutsOptions {
  /** Where to listen. Defaults to `editor.host`. Pass your app root to also cover the chrome. */
  target?: EventTarget;
  /** Defaults to the whole registry. */
  commands?: () => readonly Command[];
}

export interface MountedShortcuts {
  destroy(): void;
}

interface Binding {
  spec: ShortcutSpec;
  cmd: Command;
}

/**
 * Start handling the registry's shortcuts on `target`. Opt-in: importing this
 * module installs nothing. A matched, enabled command has its default action
 * prevented and the event stopped (so a tool listening on `window` does not
 * ALSO act on Ctrl+D) unless the command is marked `passthrough`. A matched
 * but disabled command lets the key through untouched.
 */
export function mountShortcuts(editor: Editor, opts: MountShortcutsOptions = {}): MountedShortcuts {
  const target: EventTarget = opts.target ?? editor.host;
  const source = opts.commands ?? getCommands;

  let bindings: Binding[] = [];
  const rebuild = (): void => {
    bindings = [];
    for (const cmd of source()) {
      for (const s of effectiveShortcuts(cmd)) {
        const spec = parseShortcut(s);
        if (spec) bindings.push({ spec, cmd });
      }
    }
  };
  rebuild();
  const offA = subscribeCommands(rebuild);
  const offB = subscribeShortcuts(rebuild);

  const onKeyDown = (ev: Event): void => {
    const e = ev as KeyboardEvent;
    if (e.defaultPrevented || e.isComposing) return;
    if (isIgnoredTarget(e.target)) return;
    for (const b of bindings) {
      if (!matchesShortcut(e, b.spec)) continue;
      if (!isCommandEnabled(b.cmd, editor)) continue;
      e.preventDefault();
      if (!b.cmd.passthrough) e.stopPropagation();
      try {
        const r = b.cmd.run(editor);
        if (r && typeof (r as Promise<void>).catch === 'function') {
          (r as Promise<void>).catch((err: unknown) => editor.toast(String((err as Error)?.message ?? err)));
        }
      } catch (err) {
        editor.toast(String((err as Error)?.message ?? err));
      }
      return;
    }
  };
  target.addEventListener('keydown', onKeyDown);

  return {
    destroy() {
      target.removeEventListener('keydown', onKeyDown);
      offA();
      offB();
    },
  };
}
