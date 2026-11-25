/**
 * a11y — making the canvas reachable.
 *
 * The document lives in a <canvas>, which a screen reader sees as an empty box
 * and a keyboard user cannot enter. mountA11y() fixes that with four pieces:
 *
 *  1. A visually-hidden ARIA tree mirroring the shapes at the CURRENT FRAME
 *     LEVEL (root, or the frame you have dived into), z-ordered and nested
 *     under frames and groups. Capped at `treeCap` nodes (default 400) and
 *     rebuilt on a debounce, and only for transactions that can change names or
 *     structure — a drag (x/y/w/h) costs nothing. The tree is NOT tabbable: the
 *     canvas host is the single tab stop and exposes the current shape through
 *     aria-activedescendant.
 *  2. Keyboard traversal in reading order (rows top-to-bottom, left-to-right
 *     within a row tolerance). Tab / Shift+Tab step through shapes and fall
 *     through to the browser at either end, so the canvas never traps focus.
 *  3. A rate-limited live region (coalesced per channel, settled result only).
 *  4. Focus helpers (trapFocus, rememberFocus), a high-contrast toggle and
 *     auditA11y() — a pure DOM audit usable as a regression test.
 *
 * Everything is opt-in via mountA11y(); importing this module has no effects.
 */

import type { Editor } from '@/editor';
import type { Patch, Shape, ShapeId, ToolId, Vec } from '@/core/types';
import { scaleOf } from '@/core/camera';
import { shapeBounds } from '@/core/navigation';
import { getShapeUtil, hasShapeUtil } from '@/render/shapes/index';

// ===========================================================================
// Accessible names
// ===========================================================================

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

const LINE_NAMES: Record<string, string> = {
  line: 'Line',
  polyline: 'Polyline',
  bezier: 'Curve',
  polygon: 'Polygon',
};

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}\u2026` : t;
}

/** The human noun for a shape: "Rectangle", "Sticky note", "Highlighter stroke". */
export function shapeKindLabel(shape: Shape): string {
  switch (shape.type) {
    case 'geo':
      return GEO_NAMES[shape.geo] ?? 'Shape';
    case 'draw':
      return shape.highlighter ? 'Highlighter stroke' : 'Drawing';
    case 'text':
      return 'Text';
    case 'note':
      return 'Sticky note';
    case 'image':
      return 'Image';
    case 'line':
      return LINE_NAMES[shape.kind] ?? 'Line';
    case 'arrow':
      return 'Arrow';
    case 'frame':
      return 'Frame';
    case 'group':
      return 'Group';
    default:
      return 'Shape';
  }
}

/** The text a shape carries: its label, its text, or a frame's name. '' when none. */
export function shapeText(shape: Shape): string {
  switch (shape.type) {
    case 'geo':
    case 'arrow':
      return clip(shape.label?.text ?? '', 100);
    case 'text':
    case 'note':
      return clip(shape.props?.text ?? '', 100);
    case 'frame':
      return clip(shape.name ?? '', 100);
    default:
      return '';
  }
}

/**
 * The accessible name for a tree entry. A shape with text is named by it
 * ("Rectangle: Budget", "Frame: Q3 plan"); otherwise by kind and position
 * ("Rectangle, 3 of 12") so two unlabelled shapes are still told apart.
 */
export function accessibleName(shape: Shape, pos?: { index: number; total: number }): string {
  const kind = shapeKindLabel(shape);
  const text = shapeText(shape);
  let name = text ? `${kind}: ${text}` : kind;
  if (!text && pos) name += `, ${pos.index} of ${pos.total}`;
  if (shape.locked) name += ', locked';
  return name;
}

/** Phrase used by the live region: "Rectangle with text 'Budget', selected". */
export function describeShape(shape: Shape, childCount?: number): string {
  const kind = shapeKindLabel(shape);
  const text = shapeText(shape);
  let s: string;
  if (shape.type === 'frame') s = text ? `Frame '${text}'` : 'Frame';
  else s = text ? `${kind} with text '${clip(text, 60)}'` : kind;
  if (shape.type === 'group' && childCount !== undefined) s += ` of ${childCount} shape${childCount === 1 ? '' : 's'}`;
  if (shape.locked) s += ', locked';
  return s;
}

// ===========================================================================
// Spatial order
// ===========================================================================

export interface SpatialItem {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Reading order: rows top-to-bottom, left-to-right within a row.
 *
 * Items are sorted by vertical centre and swept into rows. An item joins the
 * current row when its centre lies within `tolerance` of the row's running
 * mean centre; by default the tolerance is half the smaller of the item's
 * height and the row's shortest member (floored at 4 world units) — i.e. two
 * shapes share a row when each one's centre falls inside the other's band.
 * That is why a few units of vertical jitter never splits a row, and why a
 * tall box beside small ones does not swallow the row below it.
 */
export function readingOrder<T extends SpatialItem>(items: readonly T[], tolerance?: number): T[] {
  const withCy = items.map((it) => ({ it, cy: it.y + it.h / 2 }));
  withCy.sort((a, b) => a.cy - b.cy || a.it.x - b.it.x || (a.it.id < b.it.id ? -1 : 1));
  const rows: { members: typeof withCy; sumCy: number; minH: number }[] = [];
  for (const e of withCy) {
    const row = rows[rows.length - 1];
    if (row) {
      const mean = row.sumCy / row.members.length;
      const tol = tolerance ?? Math.max(4, 0.5 * Math.min(e.it.h, row.minH));
      if (Math.abs(e.cy - mean) <= tol) {
        row.members.push(e);
        row.sumCy += e.cy;
        row.minH = Math.min(row.minH, e.it.h);
        continue;
      }
    }
    rows.push({ members: [e], sumCy: e.cy, minH: e.it.h });
  }
  const out: T[] = [];
  for (const row of rows) {
    row.members.sort((a, b) => a.it.x - b.it.x || (a.it.id < b.it.id ? -1 : 1));
    for (const m of row.members) out.push(m.it);
  }
  return out;
}

export type Direction = 'left' | 'right' | 'up' | 'down';

/**
 * The nearest item in a direction from a point: within a 90-degree cone,
 * scored by distance along the axis plus double the sideways offset so a shape
 * straight ahead beats a nearer one off to the side.
 */
export function nearestInDirection<T extends SpatialItem>(
  items: readonly T[],
  from: Vec,
  dir: Direction,
  excludeId?: string
): T | null {
  let best: T | null = null;
  let bestScore = Infinity;
  for (const it of items) {
    if (it.id === excludeId) continue;
    const dx = it.x + it.w / 2 - from.x;
    const dy = it.y + it.h / 2 - from.y;
    const along = dir === 'right' ? dx : dir === 'left' ? -dx : dir === 'down' ? dy : -dy;
    const across = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx);
    if (along <= 0 || across > along) continue;
    const score = along + 2 * across;
    if (score < bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return best;
}

// ===========================================================================
// Live region
// ===========================================================================

export interface AnnouncerOpts {
  /** Quiet period before a coalesced announcement is spoken. Default 300 ms. */
  delayMs?: number;
  /** Longest a continuous burst may defer speech. Default 2000 ms. */
  maxWaitMs?: number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (h: number) => void;
}

export interface Announcer {
  /**
   * Queue a message. Messages on the same `channel` replace each other, so a
   * burst of selection changes speaks once, with the latest. Different channels
   * in one window are spoken together, in first-seen order.
   * `assertive` skips the queue and interrupts (errors).
   */
  announce(message: string, opts?: { channel?: string; assertive?: boolean }): void;
  /** Speak anything pending right now. */
  flush(): void;
  readonly politeEl: HTMLElement;
  readonly assertiveEl: HTMLElement;
  destroy(): void;
}

export function createAnnouncer(parent: HTMLElement, o: AnnouncerOpts = {}): Announcer {
  const doc = parent.ownerDocument;
  const delay = o.delayMs ?? 300;
  const maxWait = o.maxWaitMs ?? 2000;
  const setT = o.setTimer ?? ((fn, ms) => window.setTimeout(fn, ms));
  const clearT = o.clearTimer ?? ((h) => window.clearTimeout(h));

  const make = (role: 'status' | 'alert', live: 'polite' | 'assertive'): HTMLElement => {
    const el = doc.createElement('div');
    el.className = 'slate-sr-only';
    el.setAttribute('role', role);
    el.setAttribute('aria-live', live);
    el.setAttribute('aria-atomic', 'true');
    parent.appendChild(el);
    return el;
  };
  const politeEl = make('status', 'polite');
  const assertiveEl = make('alert', 'assertive');

  const pending = new Map<string, string>();
  let timer: number | null = null;
  let burstStart = 0;
  let flip = false;

  const speak = (el: HTMLElement, text: string): void => {
    // Alternating a trailing nbsp makes a repeated identical message re-announce.
    flip = !flip;
    el.textContent = flip ? text : `${text}\u00a0`;
  };

  const clearTimerIfAny = (): void => {
    if (timer !== null) {
      clearT(timer);
      timer = null;
    }
  };

  const flush = (): void => {
    clearTimerIfAny();
    if (pending.size === 0) return;
    const text = [...pending.values()].join('. ');
    pending.clear();
    speak(politeEl, text);
  };

  return {
    announce(message, opts) {
      if (!message) return;
      if (opts?.assertive) {
        speak(assertiveEl, message);
        return;
      }
      const channel = opts?.channel ?? 'misc';
      pending.delete(channel); // re-insert so ordering follows the latest event
      pending.set(channel, message);
      const now = Date.now();
      if (timer === null) burstStart = now;
      clearTimerIfAny();
      const wait = Math.max(0, Math.min(delay, burstStart + maxWait - now));
      timer = setT(flush, wait);
    },
    flush,
    politeEl,
    assertiveEl,
    destroy() {
      clearTimerIfAny();
      pending.clear();
      politeEl.remove();
      assertiveEl.remove();
    },
  };
}

// ===========================================================================
// Focus helpers
// ===========================================================================

const FOCUSABLE =
  'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, ' +
  '[contenteditable=""], [contenteditable="true"], [tabindex]';

function isHiddenEl(el: Element): boolean {
  for (let n: Element | null = el; n; n = n.parentElement) {
    if (n.hasAttribute('hidden') || n.hasAttribute('inert')) return true;
    const cs = n.ownerDocument.defaultView?.getComputedStyle(n);
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
  }
  return false;
}

/** Elements inside `root` a Tab key can land on, in DOM order. */
export function getFocusable(root: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))) {
    const ti = el.getAttribute('tabindex');
    if (ti !== null && Number(ti) < 0) continue;
    if ((el as HTMLButtonElement).disabled) continue;
    if (isHiddenEl(el)) continue;
    out.push(el);
  }
  return out;
}

/**
 * Remember where focus is now; the returned function puts it back (to
 * `fallback` when the original element has gone). Use around anything that
 * moves focus away temporarily: menus, popovers, dialogs.
 */
export function rememberFocus(fallback?: HTMLElement | null): () => void {
  const prev = document.activeElement as HTMLElement | null;
  return () => {
    const target = prev && prev.isConnected && prev !== document.body ? prev : fallback;
    if (target && target.isConnected) target.focus({ preventScroll: true });
  };
}

export interface FocusTrapOpts {
  /** Element (or selector within the container) to focus first. Default: first focusable. */
  initialFocus?: HTMLElement | string | null;
  /** Restore focus to what had it before the trap. Default true. */
  restoreFocus?: boolean;
  /** Where to send focus if the previous element has gone. */
  fallbackFocus?: HTMLElement | null;
  /**
   * Called on Escape. The owner should close the dialog (which calls release).
   * With no handler Escape releases the trap itself so the user is never stuck.
   */
  onEscape?: () => void;
}

export interface FocusTrap {
  release(): void;
  readonly active: boolean;
}

const trapStack: FocusTrap[] = [];

/**
 * Keep Tab / Shift+Tab inside `container` until released. Nested traps are
 * stacked: only the most recent responds, and releasing it re-activates the
 * one beneath.
 */
export function trapFocus(container: HTMLElement, opts: FocusTrapOpts = {}): FocusTrap {
  const doc = container.ownerDocument;
  const restore = opts.restoreFocus === false ? null : rememberFocus(opts.fallbackFocus);
  let active = true;

  const isTop = (): boolean => trapStack[trapStack.length - 1] === trap;

  const onKeyDown = (e: KeyboardEvent): void => {
    if (!isTop()) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (opts.onEscape) opts.onEscape();
      else trap.release();
      return;
    }
    if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) return;
    const items = getFocusable(container);
    if (items.length === 0) {
      e.preventDefault();
      if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
      container.focus();
      return;
    }
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    const cur = doc.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (cur === first || !cur || !container.contains(cur)) {
        e.preventDefault();
        last.focus();
      }
    } else if (cur === last || !cur || !container.contains(cur)) {
      e.preventDefault();
      first.focus();
    }
  };

  // Focus that escapes by other means (click, script) is pulled back in.
  const onFocusIn = (e: FocusEvent): void => {
    if (!isTop()) return;
    const t = e.target as Node | null;
    if (t && !container.contains(t)) {
      const items = getFocusable(container);
      (items[0] ?? container).focus();
    }
  };

  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('focusin', onFocusIn);

  const trap: FocusTrap = {
    get active() {
      return active;
    },
    release() {
      if (!active) return;
      active = false;
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('focusin', onFocusIn);
      const i = trapStack.indexOf(trap);
      if (i >= 0) trapStack.splice(i, 1);
      restore?.();
    },
  };
  trapStack.push(trap);

  let initial: HTMLElement | null = null;
  if (typeof opts.initialFocus === 'string') initial = container.querySelector<HTMLElement>(opts.initialFocus);
  else if (opts.initialFocus) initial = opts.initialFocus;
  if (!initial) initial = getFocusable(container)[0] ?? null;
  if (!initial) {
    if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
    initial = container;
  }
  initial.focus();
  return trap;
}

// ===========================================================================
// Audit
// ===========================================================================

export type A11yRule = 'no-name' | 'symbol-only-name' | 'img-alt' | 'canvas-name' | 'focus-style' | 'contrast';

export interface A11yFinding {
  rule: A11yRule;
  severity: 'error' | 'warning';
  element: Element;
  /** Short tag#id.class description for reports. */
  selector: string;
  message: string;
}

export interface AuditOpts {
  rules?: readonly A11yRule[];
  /** Used when no ancestor has an opaque background. Default '#ffffff'. */
  pageBackground?: string;
  /**
   * CSS custom properties to resolve `var(--x)` against, for environments (jsdom)
   * that do not cascade them. Keys include the leading `--`.
   */
  customProperties?: Record<string, string>;
}

export interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  transparent: 'rgba(0,0,0,0)',
  red: '#ff0000',
  gray: '#808080',
  grey: '#808080',
};

/** Parse #rgb, #rrggbb, #rrggbbaa, rgb()/rgba() (comma or space syntax), hsl() and a few names. */
export function parseColor(input: string): RGBA | null {
  let s = input.trim().toLowerCase();
  if (NAMED[s]) s = NAMED[s] as string;
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    const h = m[1] as string;
    if (h.length === 3 || h.length === 4) {
      const [r, g, b, a] = [...h].map((c) => parseInt(c + c, 16)) as [number, number, number, number | undefined];
      return { r, g, b, a: a === undefined ? 1 : a / 255 };
    }
    if (h.length === 6 || h.length === 8) {
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
        a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }
  m = /^rgba?\(\s*([^)]+)\)$/.exec(s);
  if (m) {
    const parts = (m[1] as string).split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const ch = (p: string): number => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p));
    const a = parts[3] === undefined ? 1 : parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
    const v = { r: ch(parts[0] as string), g: ch(parts[1] as string), b: ch(parts[2] as string), a };
    return [v.r, v.g, v.b, v.a].some((n) => Number.isNaN(n)) ? null : v;
  }
  m = /^hsla?\(\s*([^)]+)\)$/.exec(s);
  if (m) {
    const parts = (m[1] as string).split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const h = (((parseFloat(parts[0] as string) % 360) + 360) % 360) / 360;
    const sat = parseFloat(parts[1] as string) / 100;
    const l = parseFloat(parts[2] as string) / 100;
    const a = parts[3] === undefined ? 1 : parseFloat(parts[3]);
    const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat;
    const p = 2 * l - q;
    const f = (t: number): number => {
      const x = (t + 1) % 1;
      const v = x < 1 / 6 ? p + (q - p) * 6 * x : x < 1 / 2 ? q : x < 2 / 3 ? p + (q - p) * (2 / 3 - x) * 6 : p;
      return v * 255;
    };
    return { r: f(h + 1 / 3), g: f(h), b: f(h - 1 / 3), a };
  }
  return null;
}

export function relativeLuminance(c: RGBA): number {
  const lin = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** Composite `top` over an opaque `bottom`. */
export function composite(top: RGBA, bottom: RGBA): RGBA {
  const a = top.a;
  return {
    r: top.r * a + bottom.r * (1 - a),
    g: top.g * a + bottom.g * (1 - a),
    b: top.b * a + bottom.b * (1 - a),
    a: 1,
  };
}

/** WCAG contrast ratio, 1..21. Both colours must be opaque. */
export function contrastRatio(fg: RGBA, bg: RGBA): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function describeEl(el: Element): string {
  const id = el.id ? `#${el.id}` : '';
  const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
  return `${el.tagName.toLowerCase()}${id}${cls}`;
}

const INTERACTIVE =
  'button, a[href], input:not([type="hidden"]), select, textarea, summary, ' +
  '[role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="radio"], [role="tab"], ' +
  '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="slider"], ' +
  '[role="textbox"], [role="combobox"], [role="searchbox"], [role="spinbutton"]';

interface NameResult {
  name: string;
  /** 'content' means the name came from inner text, the weakest source. */
  source: 'labelledby' | 'aria-label' | 'native' | 'content' | 'title' | 'none';
}

function contentText(el: Element): string {
  let out = '';
  for (const n of Array.from(el.childNodes)) {
    if (n.nodeType === 3) out += n.textContent ?? '';
    else if (n.nodeType === 1) {
      const c = n as Element;
      if (c.getAttribute('aria-hidden') === 'true' || c.hasAttribute('hidden')) continue;
      const lbl = c.getAttribute('aria-label')?.trim();
      const tag = c.tagName.toLowerCase();
      if (lbl) out += ` ${lbl} `;
      else if (tag === 'img') out += ` ${c.getAttribute('alt') ?? ''} `;
      else if (tag === 'svg') out += ` ${c.querySelector('title')?.textContent ?? ''} `;
      else out += contentText(c);
    }
  }
  return out;
}

/** Simplified accessible-name computation (aria-labelledby, aria-label, native, content, title). */
export function computeAccessibleName(el: Element): NameResult {
  const doc = el.ownerDocument;
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const txt = by
      .split(/\s+/)
      .map((id) => {
        const r = doc.getElementById(id);
        return r ? contentText(r).concat(r.getAttribute('aria-label') ?? '') : '';
      })
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (txt) return { name: txt, source: 'labelledby' };
  }
  const al = el.getAttribute('aria-label')?.trim();
  if (al) return { name: al, source: 'aria-label' };

  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  if (tag === 'img' || tag === 'area' || (tag === 'input' && type === 'image')) {
    const alt = el.getAttribute('alt')?.trim();
    if (alt) return { name: alt, source: 'native' };
  } else if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset')) {
    const v = el.getAttribute('value')?.trim() || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
    if (v) return { name: v, source: 'native' };
  } else if (tag === 'input' || tag === 'select' || tag === 'textarea') {
    const labels: Element[] = [];
    const id = el.getAttribute('id');
    if (id) doc.querySelectorAll(`label[for="${CSS_escape(id)}"]`).forEach((l) => labels.push(l));
    const wrap = el.closest('label');
    if (wrap && !labels.includes(wrap)) labels.push(wrap);
    const txt = labels.map((l) => contentText(l)).join(' ').replace(/\s+/g, ' ').trim();
    if (txt) return { name: txt, source: 'native' };
  } else if (tag === 'svg' || el.getAttribute('role') === 'img') {
    const t = el.querySelector('title')?.textContent?.trim();
    if (t) return { name: t, source: 'native' };
  } else {
    const txt = contentText(el).replace(/\s+/g, ' ').trim();
    if (txt) return { name: txt, source: 'content' };
  }
  const title = el.getAttribute('title')?.trim();
  if (title) return { name: title, source: 'title' };
  return { name: '', source: 'none' };
}

function CSS_escape(s: string): string {
  return s.replace(/["\\]/g, '\\$&');
}

function hiddenFromAT(el: Element, cache: WeakMap<Element, boolean>): boolean {
  const known = cache.get(el);
  if (known !== undefined) return known;
  let hidden = el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true';
  if (!hidden) {
    const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
    hidden = !!cs && (cs.display === 'none' || cs.visibility === 'hidden');
  }
  if (!hidden && el.parentElement) hidden = hiddenFromAT(el.parentElement, cache);
  cache.set(el, hidden);
  return hidden;
}

function resolveVars(value: string, el: Element, custom: Record<string, string>, depth = 0): string | null {
  if (!value.includes('var(')) return value;
  if (depth > 6) return null;
  let failed = false;
  const view = el.ownerDocument.defaultView;
  const out = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/g, (_m, name: string, fb?: string) => {
    let v = custom[name] ?? '';
    if (!v && view) {
      for (let n: Element | null = el; n && !v; n = n.parentElement) {
        v = view.getComputedStyle(n).getPropertyValue(name).trim();
      }
    }
    if (!v && fb) v = fb.trim();
    if (!v) failed = true;
    return v;
  });
  if (failed) return null;
  return resolveVars(out, el, custom, depth + 1);
}

function colorProp(el: Element, prop: string, custom: Record<string, string>): RGBA | null {
  const view = el.ownerDocument.defaultView;
  if (!view) return null;
  const cs = view.getComputedStyle(el);
  const candidates = [cs.getPropertyValue(prop).trim()];
  if (prop === 'background-color') {
    // jsdom keeps `background: var(--x)` unexpanded and reports background-color as transparent.
    const sh = cs.getPropertyValue('background');
    const m = /(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|var\([^)]*\)|(?:white|black|transparent))/.exec(sh);
    if (m) candidates.push(m[1] as string);
  }
  let first: RGBA | null = null;
  for (const raw of candidates) {
    if (!raw) continue;
    const resolved = resolveVars(raw, el, custom);
    const c = resolved === null ? null : parseColor(resolved);
    if (c && c.a > 0) return c;
    first = first ?? c;
  }
  return first;
}

function effectiveBackground(
  el: Element,
  custom: Record<string, string>,
  page: RGBA
): RGBA | 'unknown' {
  const layers: RGBA[] = [];
  for (let n: Element | null = el; n; n = n.parentElement) {
    const view: Window | null = n.ownerDocument.defaultView;
    const cs = view?.getComputedStyle(n);
    const img = cs?.getPropertyValue('background-image').trim();
    if (img && img !== 'none') return 'unknown';
    const raw = cs?.getPropertyValue('background').trim();
    if (raw && raw.includes('var(') && resolveVars(raw, n, custom) === null) return 'unknown';
    const c = colorProp(n, 'background-color', custom);
    if (c && c.a > 0) {
      layers.push(c);
      if (c.a >= 1) break;
    }
  }
  let acc: RGBA = page;
  for (let i = layers.length - 1; i >= 0; i--) acc = composite(layers[i] as RGBA, acc);
  return acc;
}

function opacityChain(el: Element): number {
  let o = 1;
  const view = el.ownerDocument.defaultView;
  for (let n: Element | null = el; n; n = n.parentElement) {
    const v = parseFloat(view?.getComputedStyle(n).opacity ?? '');
    if (!Number.isNaN(v)) o *= v;
  }
  return o;
}

const FOCUS_DECLS = ['outline', 'outline-style', 'outline-color', 'outline-width', 'box-shadow', 'border', 'border-color', 'background', 'background-color'];

interface FocusRule {
  bases: string[];
}

function collectFocusRules(doc: Document): FocusRule[] {
  const out: FocusRule[] = [];
  const visit = (rules: CSSRuleList): void => {
    for (const r of Array.from(rules)) {
      const sr = r as CSSStyleRule;
      if (sr.selectorText && sr.style) {
        if (!/:focus(?:-visible)?(?![\w-])/.test(sr.selectorText)) continue;
        const gives = FOCUS_DECLS.some((p) => {
          const v = sr.style.getPropertyValue(p).trim();
          return v !== '' && v !== 'none' && v !== '0' && v !== 'transparent';
        });
        if (!gives) continue;
        const bases: string[] = [];
        for (const part of sr.selectorText.split(',')) {
          if (!/:focus(?:-visible)?(?![\w-])/.test(part)) continue;
          const base = part.replace(/:focus(?:-visible)?(?![\w-])/g, '').trim();
          if (base === '' || base === '*') continue; // universal rules lose to element-specific outline:none
          bases.push(base);
        }
        if (bases.length) out.push({ bases });
      } else if ((r as CSSGroupingRule).cssRules) {
        visit((r as CSSGroupingRule).cssRules);
      }
    }
  };
  try {
    for (const sheet of Array.from(doc.styleSheets)) {
      try {
        visit(sheet.cssRules);
      } catch {
        /* cross-origin sheet */
      }
    }
  } catch {
    /* no CSSOM */
  }
  return out;
}

interface OutlineRule {
  selectors: string[];
  /** True when the rule sets outline to none / 0, false when it sets a real outline. */
  none: boolean;
}

const isNoneOutline = (v: string): boolean => /^(none|0|0px)(\s|$)/.test(v.trim());

/** Authored non-focus rules that set an outline, in source order (later wins). */
function collectOutlineRules(doc: Document): OutlineRule[] {
  const out: OutlineRule[] = [];
  const visit = (rules: CSSRuleList): void => {
    for (const r of Array.from(rules)) {
      const sr = r as CSSStyleRule;
      if (sr.selectorText && sr.style) {
        if (/:focus|:hover|:active|:disabled/.test(sr.selectorText)) continue;
        const v =
          sr.style.getPropertyValue('outline').trim() ||
          sr.style.getPropertyValue('outline-style').trim() ||
          sr.style.getPropertyValue('outline-width').trim();
        if (!v) continue;
        const selectors = sr.selectorText.split(',').map((x) => x.trim());
        if (selectors.every((x) => x === '*' || x === ':root')) continue;
        out.push({ selectors, none: isNoneOutline(v) });
      } else if ((r as CSSGroupingRule).cssRules) {
        visit((r as CSSGroupingRule).cssRules);
      }
    }
  };
  try {
    for (const sheet of Array.from(doc.styleSheets)) {
      try {
        visit(sheet.cssRules);
      } catch {
        /* cross-origin sheet */
      }
    }
  } catch {
    /* no CSSOM */
  }
  return out;
}

function nativelyFocusable(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if ((el as HTMLButtonElement).disabled) return false;
  const ti = el.getAttribute('tabindex');
  if (ti !== null) return Number(ti) >= 0;
  if (tag === 'a' || tag === 'area') return el.hasAttribute('href');
  if (tag === 'input') return el.getAttribute('type') !== 'hidden';
  return tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary' || (el as HTMLElement).isContentEditable === true;
}

/**
 * Audit a DOM subtree. Pure: reads the DOM and stylesheets, mutates nothing.
 *
 * Static limits, honestly stated: focus-style looks for an author rule that
 * replaces a removed outline (it cannot run :focus-visible); contrast needs
 * resolvable colours (flat backgrounds only, gradients and images are skipped
 * as unknown) and in jsdom needs `customProperties` for var() tokens.
 */
export function auditA11y(root: ParentNode, opts: AuditOpts = {}): A11yFinding[] {
  const want = new Set<A11yRule>(
    opts.rules ?? ['no-name', 'symbol-only-name', 'img-alt', 'canvas-name', 'focus-style', 'contrast']
  );
  const custom = opts.customProperties ?? {};
  const page = parseColor(opts.pageBackground ?? '#ffffff') ?? { r: 255, g: 255, b: 255, a: 1 };
  const findings: A11yFinding[] = [];
  const hid = new WeakMap<Element, boolean>();
  const add = (rule: A11yRule, severity: 'error' | 'warning', element: Element, message: string): void => {
    findings.push({ rule, severity, element, selector: describeEl(element), message });
  };

  const doc = (root as Node).ownerDocument ?? (root as Document);

  // 1. Controls with no accessible name (and glyph-only names).
  if (want.has('no-name') || want.has('symbol-only-name')) {
    for (const el of Array.from(root.querySelectorAll(INTERACTIVE))) {
      if (hiddenFromAT(el, hid)) continue;
      const { name, source } = computeAccessibleName(el);
      if (!name) {
        if (want.has('no-name')) add('no-name', 'error', el, 'Control has no accessible name');
      } else if (source === 'content' && !/[\p{L}\p{N}]/u.test(name) && want.has('symbol-only-name')) {
        add(
          'symbol-only-name',
          'warning',
          el,
          `Name "${name}" is only symbols and will be read as a glyph description; add aria-label`
        );
      }
    }
  }

  // 2. Images and canvases.
  if (want.has('img-alt') || want.has('canvas-name')) {
    for (const el of Array.from(root.querySelectorAll('img, [role="img"], svg[role], input[type="image"], canvas'))) {
      if (hiddenFromAT(el, hid)) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'canvas') {
        if (!want.has('canvas-name')) continue;
        const named = computeAccessibleName(el).name || (el.textContent ?? '').trim();
        if (!named && el.getAttribute('role') !== 'presentation' && el.getAttribute('role') !== 'none') {
          add('canvas-name', 'warning', el, 'Canvas has no accessible name or fallback content');
        }
        continue;
      }
      if (!want.has('img-alt')) continue;
      if (tag === 'img' || (tag === 'input' && el.getAttribute('type') === 'image')) {
        if (!el.hasAttribute('alt') && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')) {
          add('img-alt', 'error', el, 'Image has no alt attribute (use alt="" if decorative)');
        }
      } else if (el.getAttribute('role') === 'img' && !computeAccessibleName(el).name) {
        add('img-alt', 'error', el, 'role="img" element has no accessible name');
      }
    }
  }

  // 3. Focus visibility.
  if (want.has('focus-style')) {
    const focusRules = collectFocusRules(doc);
    const outlineRules = collectOutlineRules(doc);
    for (const el of Array.from(root.querySelectorAll(FOCUSABLE))) {
      if (!nativelyFocusable(el) || hiddenFromAT(el, hid)) continue;
      // Computed outline-style is 'none' for everything by default, so look for
      // an AUTHORED removal: the last matching rule, or an inline declaration.
      let suppressed = false;
      for (const r of outlineRules) {
        if (
          r.selectors.some((sel) => {
            try {
              return el.matches(sel);
            } catch {
              return false;
            }
          })
        ) {
          suppressed = r.none;
        }
      }
      const inline = (el as HTMLElement).style;
      const iv = inline?.getPropertyValue('outline') || inline?.getPropertyValue('outline-style') || '';
      if (iv.trim()) suppressed = isNoneOutline(iv);
      if (!suppressed) continue;
      const rescued = focusRules.some((r) =>
        r.bases.some((b) => {
          try {
            return el.matches(b);
          } catch {
            return false;
          }
        })
      );
      if (!rescued) {
        add('focus-style', 'error', el, 'Outline is removed and no :focus / :focus-visible rule replaces it');
      }
    }
  }

  // 4. Colour contrast.
  if (want.has('contrast')) {
    const view = doc.defaultView;
    for (const el of Array.from(root.querySelectorAll('*'))) {
      let own = false;
      for (const n of Array.from(el.childNodes)) {
        if (n.nodeType === 3 && (n.textContent ?? '').trim()) {
          own = true;
          break;
        }
      }
      if (!own || (el as HTMLButtonElement).disabled || hiddenFromAT(el, hid)) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style') continue;
      const fg0 = colorProp(el, 'color', custom);
      if (!fg0) continue;
      const bg = effectiveBackground(el, custom, page);
      if (bg === 'unknown') continue;
      const fg = composite({ ...fg0, a: fg0.a * opacityChain(el) }, bg);
      const ratio = contrastRatio(fg, bg);
      const cs = view?.getComputedStyle(el);
      const size = parseFloat(cs?.fontSize ?? '') || 16;
      const wRaw = cs?.fontWeight ?? '';
      const weight = wRaw === 'bold' ? 700 : parseInt(wRaw, 10) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      const need = large ? 3 : 4.5;
      if (ratio < need) {
        add('contrast', 'error', el, `Contrast ${ratio.toFixed(2)}:1 is below ${need}:1 for ${size}px text`);
      }
    }
  }

  return findings;
}

// ===========================================================================
// mountA11y
// ===========================================================================

export interface A11yOptions {
  /** Max nodes in the hidden tree. Default 400. */
  treeCap?: number;
  /** Quiet period before rebuilding the tree after a relevant change. Default 200 ms. */
  treeDebounceMs?: number;
  announceDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (h: number) => void;
  /** Speak editor.toast() messages (wraps and later restores it). Default true. */
  hookToasts?: boolean;
  /** Apply the saved / OS-preferred contrast setting on mount. Default true. */
  restoreContrast?: boolean;
  /** Accessible label for the board. Default "Whiteboard canvas". */
  label?: string;
}

export interface A11yHandle {
  destroy(): void;
  /** Queue a live-region message (coalesced per channel). */
  announce(message: string, opts?: { channel?: string; assertive?: boolean }): void;
  /** Feed autosave state changes here: `onState: (s) => a11y.announceSaveState(s)`. */
  announceSaveState(state: { status: string; willRetryInMs?: number | null }): void;
  readonly highContrast: boolean;
  setHighContrast(on: boolean): void;
  toggleHighContrast(): boolean;
  /** Select the next / previous shape in reading order. False when there is none. */
  selectNext(): boolean;
  selectPrevious(): boolean;
  /** Select the nearest shape in a direction. */
  selectInDirection(dir: Direction): boolean;
  /** Rebuild the hidden tree immediately. */
  refresh(): void;
  readonly treeEl: HTMLElement;
  /** Number of nodes currently in the tree. */
  readonly nodeCount: number;
}

const TOOL_LABELS: Record<ToolId, string> = {
  select: 'Select',
  hand: 'Pan',
  draw: 'Pen',
  highlighter: 'Highlighter',
  eraser: 'Eraser',
  geo: 'Shape',
  line: 'Line',
  arrow: 'Arrow',
  text: 'Text',
  note: 'Sticky note',
  frame: 'Frame',
  image: 'Image',
  laser: 'Laser pointer',
  eyedropper: 'Eyedropper',
  measure: 'Measure',
};

/** Fields whose change can alter a tree entry's name, nesting or order. */
const TREE_KEYS = ['parent', 'index', 'label', 'props', 'name', 'hidden', 'locked', 'geo', 'kind', 'highlighter'];

function patchAffectsTree(p: Patch): boolean {
  if (p.op === 'camera') return false;
  if (p.op !== 'update') return true;
  for (const k of TREE_KEYS) if (k in p.after) return true;
  return false;
}

/** Any patch that changes where shapes are, so cached reading order is stale. */
function patchAffectsLayout(p: Patch): boolean {
  return p.op !== 'camera';
}

let uidCounter = 0;

export function mountA11y(editor: Editor, opts: A11yOptions = {}): A11yHandle {
  const host = editor.host;
  const doc = host.ownerDocument;
  const store = editor.store;
  const cap = Math.max(10, opts.treeCap ?? 400);
  const debounce = opts.treeDebounceMs ?? 200;
  const setT = opts.setTimer ?? ((fn, ms) => window.setTimeout(fn, ms));
  const clearT = opts.clearTimer ?? ((h) => window.clearTimeout(h));
  const uid = `slate-a11y-${++uidCounter}`;

  // -- DOM ---------------------------------------------------------------
  const root = doc.createElement('div');
  root.className = 'slate-sr-only slate-a11y-root';
  host.appendChild(root);

  const help = doc.createElement('p');
  help.id = `${uid}-help`;
  help.textContent =
    'Whiteboard. Tab and Shift+Tab move between shapes in reading order. ' +
    'Control plus arrow keys move to the nearest shape in that direction. ' +
    'Enter edits text, enters a frame or group. Escape deselects or steps out.';
  root.appendChild(help);

  const treeEl = doc.createElement('ul');
  treeEl.setAttribute('role', 'tree');
  treeEl.setAttribute('aria-label', 'Shapes on this page');
  treeEl.setAttribute('aria-multiselectable', 'true');
  treeEl.id = `${uid}-tree`;
  root.appendChild(treeEl);

  const announcer = createAnnouncer(root, {
    delayMs: opts.announceDelayMs,
    setTimer: setT,
    clearTimer: clearT,
  });

  // Host attributes: remember originals so destroy() restores them exactly.
  const hostAttrs = ['role', 'aria-label', 'aria-roledescription', 'aria-describedby', 'aria-activedescendant'] as const;
  const savedAttrs = new Map<string, string | null>(hostAttrs.map((a) => [a, host.getAttribute(a)]));
  host.setAttribute('role', 'application');
  host.setAttribute('aria-roledescription', 'whiteboard');
  if (!host.getAttribute('aria-label')) host.setAttribute('aria-label', opts.label ?? 'Whiteboard canvas');
  host.setAttribute('aria-describedby', help.id);

  // -- tree --------------------------------------------------------------
  const nodes = new Map<ShapeId, HTMLElement>();
  let nodeCount = 0;
  let lastLevel: ShapeId | null = editor.currentFrame;
  let lastPage = store.pageId;
  let treeTimer: number | null = null;
  let treeBurstStart = 0;
  let selectedIds: ShapeId[] = [];
  let layoutVersion = 0;
  let destroyed = false;

  const visibleChildren = (parent: ShapeId | null): Shape[] => store.childrenOf(parent).filter((s) => !s.hidden);

  function buildLevel(parentEl: HTMLElement, parent: ShapeId | null, depth: number, budget: { left: number }): void {
    const kids = visibleChildren(parent);
    const total = kids.length;
    let i = 0;
    for (const s of kids) {
      if (budget.left <= 0) {
        const more = doc.createElement('li');
        more.setAttribute('role', 'treeitem');
        more.setAttribute('aria-level', String(depth));
        more.setAttribute('aria-label', `${total - i} more shape${total - i === 1 ? '' : 's'} not listed. Zoom in or use Find to reach them.`);
        parentEl.appendChild(more);
        return;
      }
      budget.left--;
      i++;
      const li = doc.createElement('li');
      li.id = `${uid}-${s.id}`;
      li.setAttribute('role', 'treeitem');
      li.setAttribute('aria-level', String(depth));
      li.setAttribute('aria-posinset', String(i));
      li.setAttribute('aria-setsize', String(total));
      li.setAttribute('aria-label', accessibleName(s, { index: i, total }));
      li.setAttribute('aria-selected', 'false');
      nodes.set(s.id, li);
      parentEl.appendChild(li);
      nodeCount++;
      if ((s.type === 'frame' || s.type === 'group') && depth < 4) {
        const sub = doc.createElement('ul');
        sub.setAttribute('role', 'group');
        li.setAttribute('aria-expanded', 'true');
        li.appendChild(sub);
        buildLevel(sub, s.id, depth + 1, budget);
      }
    }
  }

  function rebuildTree(): void {
    if (destroyed) return;
    if (treeTimer !== null) {
      clearT(treeTimer);
      treeTimer = null;
    }
    treeEl.textContent = '';
    nodes.clear();
    nodeCount = 0;
    buildLevel(treeEl, editor.currentFrame, 1, { left: cap });
    if (nodeCount === 0) {
      const empty = doc.createElement('li');
      empty.setAttribute('role', 'treeitem');
      empty.setAttribute('aria-label', 'This page is empty');
      treeEl.appendChild(empty);
    }
    syncSelectionAttrs();
  }

  function scheduleTree(): void {
    const now = Date.now();
    if (treeTimer === null) treeBurstStart = now;
    else clearT(treeTimer);
    treeTimer = setT(rebuildTree, Math.max(0, Math.min(debounce, treeBurstStart + 1000 - now)));
  }

  /** Cheap: touches only previously/newly selected nodes. */
  function syncSelectionAttrs(): void {
    for (const id of selectedIds) nodes.get(id)?.setAttribute('aria-selected', 'false');
    selectedIds = [...editor.selection.ids];
    for (const id of selectedIds) nodes.get(id)?.setAttribute('aria-selected', 'true');
    const focusId = selectedIds[selectedIds.length - 1];
    const li = focusId ? nodes.get(focusId) : undefined;
    if (li) host.setAttribute('aria-activedescendant', li.id);
    else host.removeAttribute('aria-activedescendant');
  }

  // -- navigation order ----------------------------------------------------
  let orderCache: { version: number; level: ShapeId | null; list: Shape[] } | null = null;

  function navigable(): Shape[] {
    const level = editor.currentFrame;
    if (orderCache && orderCache.version === layoutVersion && orderCache.level === level) return orderCache.list;
    const items = visibleChildren(level).map((s) => {
      const b = shapeBounds(s);
      return { id: s.id, x: b.x, y: b.y, w: b.w, h: b.h, shape: s };
    });
    const list = readingOrder(items).map((i) => i.shape);
    orderCache = { version: layoutVersion, level, list };
    return list;
  }

  /** The navigable ancestor-or-self of a shape (selection may hold group children). */
  function topAt(shape: Shape, list: Shape[]): number {
    let cur: Shape | undefined = shape;
    while (cur) {
      const idx = list.findIndex((s) => s.id === cur?.id);
      if (idx >= 0) return idx;
      cur = cur.parent ? store.get(cur.parent) : undefined;
    }
    return -1;
  }

  function anchorShape(): Shape | null {
    const ids = editor.selection.ids;
    const id = ids[ids.length - 1];
    return id ? (store.get(id) ?? null) : null;
  }

  const prefersReducedMotion = (): boolean => {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  };

  /** Pan (or zoom, if it cannot fit) so the shape is on screen. */
  function reveal(shape: Shape): void {
    const b = shapeBounds(shape);
    const cam = editor.camera;
    const s = scaleOf(cam);
    if (!(s > 0) || editor.vw <= 0 || editor.vh <= 0) return;
    const pad = 24 / s;
    const left = cam.cx - editor.vw / 2 / s + pad;
    const top = cam.cy - editor.vh / 2 / s + pad;
    const right = cam.cx + editor.vw / 2 / s - pad;
    const bottom = cam.cy + editor.vh / 2 / s - pad;
    if (b.x >= left && b.y >= top && b.x + b.w <= right && b.y + b.h <= bottom) return;
    if (b.w * s <= editor.vw - 48 && b.h * s <= editor.vh - 48) {
      editor.setCamera({ ...cam, cx: b.x + b.w / 2, cy: b.y + b.h / 2 }, { animate: !prefersReducedMotion() });
    } else {
      editor.zoomToShapes([shape.id]);
    }
  }

  function childCount(shape: Shape): number | undefined {
    return shape.type === 'group' ? store.childrenOf(shape.id).length : undefined;
  }

  function goTo(shape: Shape, list: Shape[], index: number): void {
    editor.selection.set([shape.id]);
    reveal(shape);
    announcer.announce(`${describeShape(shape, childCount(shape))}, selected, ${index + 1} of ${list.length}`, {
      channel: 'selection',
    });
  }

  function step(dir: 1 | -1): boolean {
    const list = navigable();
    if (list.length === 0) return false;
    const a = anchorShape();
    if (!a) {
      if (dir < 0) return false; // Shift+Tab with nothing selected leaves the canvas
      goTo(list[0] as Shape, list, 0);
      return true;
    }
    const at = topAt(a, list);
    if (at < 0) {
      goTo(list[0] as Shape, list, 0);
      return true;
    }
    const next = at + dir;
    if (next < 0 || next >= list.length) return false; // let Tab leave: never trap
    goTo(list[next] as Shape, list, next);
    return true;
  }

  function move(dir: Direction): boolean {
    const list = navigable();
    if (list.length === 0) {
      announcer.announce('This page is empty', { channel: 'selection' });
      return true;
    }
    const a = anchorShape();
    let from: Vec;
    let exclude: string | undefined;
    if (a) {
      const b = shapeBounds(a);
      from = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
      const idx = topAt(a, list);
      exclude = idx >= 0 ? list[idx]?.id : a.id;
    } else {
      from = { x: editor.camera.cx, y: editor.camera.cy };
    }
    const items: (SpatialItem & { shape: Shape })[] = list.map((s) => {
      const b = shapeBounds(s);
      return { id: s.id, x: b.x, y: b.y, w: b.w, h: b.h, shape: s };
    });
    // With nothing selected, "right" from the viewport centre may find nothing;
    // fall back to the first shape so an arrow press always does something.
    const hit = nearestInDirection(items, from, dir, exclude);
    if (!hit) {
      if (!a) {
        goTo(list[0] as Shape, list, 0);
        return true;
      }
      announcer.announce(`No shape to the ${dir}`, { channel: 'selection' });
      return true;
    }
    goTo(hit.shape, list, list.indexOf(hit.shape));
    return true;
  }

  function activate(): boolean {
    const sel = editor.selection.shapes;
    if (sel.length !== 1) return false;
    const s = sel[0] as Shape;
    if (s.type === 'frame') {
      editor.diveInto(s.id);
      return true;
    }
    if (s.type === 'group') {
      const kids = store.childrenOf(s.id).filter((k) => !k.hidden);
      if (kids.length === 0) return false;
      editor.selection.set(kids.map((k) => k.id));
      announcer.announce(`Inside group, ${kids.length} shape${kids.length === 1 ? '' : 's'} selected`, {
        channel: 'selection',
      });
      return true;
    }
    if (hasShapeUtil(s.type) && getShapeUtil(s.type).canEditText) {
      editor.setTool('text'); // same hand-off the select tool's double-click uses
      return true;
    }
    if (s.link) {
      editor.followLink(s.id);
      return true;
    }
    announcer.announce(`${shapeKindLabel(s)} has no text to edit`, { channel: 'selection' });
    return true;
  }

  function escape(): boolean {
    const sel = editor.selection.shapes;
    if (sel.length === 0) return false; // let the app pop a frame level etc.
    const first = sel[0] as Shape;
    const parent = first.parent ? store.get(first.parent) : undefined;
    if (parent && parent.type === 'group' && sel.every((s) => s.parent === parent.id)) {
      editor.selection.set([parent.id]);
      announcer.announce(`${describeShape(parent, childCount(parent))}, selected`, { channel: 'selection' });
      return true;
    }
    editor.selection.clear();
    return true;
  }

  const ARROWS: Record<string, Direction> = {
    ArrowLeft: 'left',
    ArrowRight: 'right',
    ArrowUp: 'up',
    ArrowDown: 'down',
  };

  function onKeyDown(e: KeyboardEvent): void {
    // Only when the canvas itself has focus: text editors, panels and menus own their keys.
    if (e.target !== host || e.defaultPrevented || e.altKey || e.metaKey) return;
    // Mid-drag, Escape belongs to the tool (cancel the drag), not to
    // selection navigation.
    if ((editor.tools as { gesturing?: boolean } | undefined)?.gesturing) return;
    let handled = false;
    const k = e.key;
    if (k === 'Tab' && !e.ctrlKey) {
      handled = step(e.shiftKey ? -1 : 1);
    } else if (ARROWS[k]) {
      // Plain arrows nudge the selection (select tool), so they navigate only
      // when nothing is selected; Ctrl+Arrow always navigates.
      if (e.ctrlKey || (!e.shiftKey && editor.selection.isEmpty)) handled = move(ARROWS[k] as Direction);
    } else if (k === 'Enter' && !e.ctrlKey && !e.shiftKey) {
      handled = activate();
    } else if (k === 'Escape') {
      handled = escape();
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }
  host.addEventListener('keydown', onKeyDown, true);

  // -- announcements -------------------------------------------------------
  let prevSelectionCount = editor.selection.ids.length;
  const offSelection = editor.selection.subscribe(() => {
    syncSelectionAttrs();
    const sel = editor.selection.shapes;
    if (sel.length === 0) {
      if (prevSelectionCount > 0) announcer.announce('Selection cleared', { channel: 'selection' });
    } else if (sel.length === 1) {
      const s = sel[0] as Shape;
      announcer.announce(`${describeShape(s, childCount(s))}, selected`, { channel: 'selection' });
    } else {
      announcer.announce(`${sel.length} shapes selected`, { channel: 'selection' });
    }
    prevSelectionCount = sel.length;
  });

  let lastTool = editor.tools.currentId;
  const offTools = editor.tools.subscribe((id) => {
    if (id === lastTool) return;
    lastTool = id;
    announcer.announce(`${TOOL_LABELS[id] ?? id} tool`, { channel: 'tool' });
  });

  const offStore = store.subscribe((tx) => {
    let tree = false;
    for (const p of tx.patches) {
      if (patchAffectsLayout(p)) layoutVersion++;
      if (!tree && patchAffectsTree(p)) tree = true;
    }
    // Navigation: a dive or page switch changes which shapes the tree mirrors.
    const frame = editor.currentFrame;
    if (frame !== lastLevel) {
      lastLevel = frame;
      tree = true;
      const f = frame ? store.get(frame) : undefined;
      announcer.announce(f && f.type === 'frame' && f.name ? `Entered frame ${f.name}` : frame ? 'Entered frame' : 'Back at the page root', {
        channel: 'nav',
      });
    }
    if (store.pageId !== lastPage) {
      lastPage = store.pageId;
      tree = true;
      layoutVersion++;
      announcer.announce(`Page ${store.page.name}`, { channel: 'nav' });
    }
    if (tree) scheduleTree();
  });

  // Toasts carry results like "Tidied 9 shapes"; mirror them to the live region.
  let restoreToast: (() => void) | null = null;
  if (opts.hookToasts !== false) {
    const original = editor.toast;
    const wrapped = (message: string): void => {
      announcer.announce(message, { channel: 'toast' });
      original.call(editor, message);
    };
    (editor as { toast: (m: string) => void }).toast = wrapped;
    restoreToast = () => {
      if ((editor as { toast: unknown }).toast === wrapped) (editor as { toast: (m: string) => void }).toast = original;
    };
  }

  // -- high contrast -----------------------------------------------------
  const STORE_KEY = 'slate.contrast';
  const readContrast = (): boolean => !!editor.theme?.highContrast || doc.documentElement.getAttribute('data-contrast') === 'high';
  function setHighContrast(on: boolean): void {
    if (typeof editor.theme?.setHighContrast === 'function') editor.theme.setHighContrast(on);
    // Set the attribute too so a theme that is a stub (or another app) still switches.
    if (on) doc.documentElement.setAttribute('data-contrast', 'high');
    else doc.documentElement.removeAttribute('data-contrast');
    try {
      localStorage.setItem(STORE_KEY, String(on));
    } catch {
      /* storage unavailable */
    }
    announcer.announce(`High contrast ${on ? 'on' : 'off'}`, { channel: 'contrast' });
  }
  if (opts.restoreContrast !== false) {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(STORE_KEY);
    } catch {
      /* storage unavailable */
    }
    if (stored === 'true') {
      doc.documentElement.setAttribute('data-contrast', 'high');
      editor.theme?.setHighContrast?.(true);
    } else if (stored === null) {
      try {
        if (window.matchMedia('(prefers-contrast: more)').matches) doc.documentElement.setAttribute('data-contrast', 'high');
      } catch {
        /* no matchMedia */
      }
    }
  }

  rebuildTree();

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      host.removeEventListener('keydown', onKeyDown, true);
      offSelection();
      offTools();
      offStore();
      restoreToast?.();
      if (treeTimer !== null) clearT(treeTimer);
      treeTimer = null;
      announcer.destroy();
      root.remove();
      for (const [attr, val] of savedAttrs) {
        if (val === null) host.removeAttribute(attr);
        else host.setAttribute(attr, val);
      }
      nodes.clear();
      orderCache = null;
    },
    announce: (m, o) => announcer.announce(m, o),
    announceSaveState(state) {
      if (state.status === 'saved') announcer.announce('Saved', { channel: 'save' });
      else if (state.status === 'error') {
        announcer.announce(
          state.willRetryInMs ? 'Could not save. Will retry.' : 'Could not save. Your changes are not saved.',
          { assertive: true }
        );
      }
    },
    get highContrast() {
      return readContrast();
    },
    setHighContrast,
    toggleHighContrast() {
      const next = !readContrast();
      setHighContrast(next);
      return next;
    },
    selectNext: () => step(1),
    selectPrevious: () => step(-1),
    selectInDirection: (d) => move(d),
    refresh: rebuildTree,
    treeEl,
    get nodeCount() {
      return nodeCount;
    },
  };
}
