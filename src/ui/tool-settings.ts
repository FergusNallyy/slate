/**
 * Tool settings popover: right-click (or long-press, or Shift+F10 / the Menu
 * key) a tool in the rail to adjust it.
 *
 * Opt-in and built lazily: nothing exists in the DOM until a popover is opened.
 * Tools are duck-typed so this module imports no tool code:
 *  - pen / highlighter: `style` + `setStyle(partial)`
 *  - eraser:            `mode` + `setMode(mode)`
 *  - arrow:             writable `routing`
 *  - shapes:            `kind` + `setKind(kind)` (the host's shape tool)
 * Controls a tool does not support are skipped; tools with no options show a
 * short description instead.
 *
 * Settings persist in localStorage (`slate.toolSettings.v1`). Storage may be
 * missing or throw (private windows, quotas): every access is guarded.
 */

import type { GeoKind, ToolId } from '@/core/types';
import type { ToolManager } from '@/tools/ToolManager';
import { PALETTE_TOKENS } from '@/ui/theme';
import { placeMenu, svgIcon } from './context-menu';
import './chrome.css';

export const TOOL_SETTINGS_KEY = 'slate.toolSettings.v1';

export interface ToolInfo {
  id: ToolId;
  label: string;
  key: string;
  icon: string;
  desc?: string;
}

export interface GeoKindInfo {
  kind: GeoKind;
  label: string;
  key?: string;
  icon: string;
}

export interface ShapeKindLike {
  readonly kind: GeoKind;
  setKind(kind: GeoKind): void;
}

export interface ToolSettingsOptions {
  tools: ToolManager;
  specs: readonly ToolInfo[];
  geoKinds: readonly GeoKindInfo[];
  shapeTool: ShapeKindLike;
  /** Look a registered tool up by id. Without it only the active tool is reachable. */
  getTool?: (id: ToolId) => unknown;
  container?: HTMLElement;
  /** Called after any setting changes (the rail refreshes its shape glyph). */
  onChange?: () => void;
  /** Override for tests; defaults to `window.localStorage` (guarded). */
  storage?: () => Pick<Storage, 'getItem' | 'setItem'> | null;
}

export interface ToolSettingsHandle {
  readonly el: HTMLElement | null;
  readonly isOpen: boolean;
  readonly openFor: ToolId | null;
  open(id: ToolId, anchor: HTMLElement): void;
  close(restoreFocus?: boolean): void;
  /** Re-apply persisted settings to a tool (or all reachable ones). Idempotent per tool. */
  applySaved(id?: ToolId): void;
  destroy(): void;
}

// ---------------------------------------------------------------------------
// Duck-typed tool shapes
// ---------------------------------------------------------------------------

type Width = 's' | 'm' | 'l' | 'xl';
const WIDTHS: readonly { v: Width; label: string; dot: number; line: number }[] = [
  { v: 's', label: 'Small', dot: 4, line: 2 },
  { v: 'm', label: 'Medium', dot: 7, line: 4 },
  { v: 'l', label: 'Large', dot: 11, line: 7 },
  { v: 'xl', label: 'Extra large', dot: 15, line: 11 },
];

interface DrawLike {
  readonly style: { stroke?: string; strokeWidth?: string; smoothing?: number; thinning?: number; taper?: boolean };
  setStyle(partial: Record<string, unknown>): void;
}
interface EraserLike {
  readonly mode: string;
  setMode(mode: 'object' | 'slice'): void;
}
interface ArrowLike {
  routing: string;
}

const isDraw = (t: unknown): t is DrawLike => !!t && typeof (t as DrawLike).setStyle === 'function' && typeof (t as DrawLike).style === 'object';
const isEraser = (t: unknown): t is EraserLike => !!t && typeof (t as EraserLike).setMode === 'function';
const isArrow = (t: unknown): t is ArrowLike => !!t && typeof (t as ArrowLike).routing === 'string';

const ROUTINGS: readonly { v: 'straight' | 'elbow' | 'curved'; label: string; icon: string }[] = [
  { v: 'straight', label: 'Straight', icon: 'M4 19L20 5' },
  { v: 'elbow', label: 'Elbow', icon: 'M4 18h8V6h8' },
  { v: 'curved', label: 'Curved', icon: 'M4 18C12 18 12 6 20 6' },
];

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

type Saved = Partial<Record<string, Record<string, unknown>>>;

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Keep only values of the right type and range. Pure. */
export function sanitiseSaved(id: string, raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  if (id === 'draw' || id === 'highlighter') {
    if (typeof r.stroke === 'string' && (/^t:[A-Za-z0-9]+$/.test(r.stroke) || /^#[0-9a-fA-F]{3,8}$/.test(r.stroke))) out.stroke = r.stroke;
    if (typeof r.strokeWidth === 'string' && WIDTHS.some((w) => w.v === r.strokeWidth)) out.strokeWidth = r.strokeWidth;
    for (const k of ['smoothing', 'thinning'] as const) {
      const n = r[k];
      if (typeof n === 'number' && Number.isFinite(n)) out[k] = Math.min(1, Math.max(0, n));
    }
    if (typeof r.taper === 'boolean') out.taper = r.taper;
  } else if (id === 'eraser') {
    if (r.mode === 'object' || r.mode === 'slice') out.mode = r.mode;
  } else if (id === 'arrow') {
    if (r.routing === 'straight' || r.routing === 'elbow' || r.routing === 'curved') out.routing = r.routing;
  } else if (id === 'geo') {
    if (typeof r.kind === 'string') out.kind = r.kind;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

let uid = 0;

export function mountToolSettings(opts: ToolSettingsOptions): ToolSettingsHandle {
  const { tools, shapeTool } = opts;
  const container = opts.container ?? document.body;
  const store = opts.storage ?? defaultStorage;
  const applied = new Set<string>();

  let panel: HTMLElement | null = null;
  let current: ToolId | null = null;
  let returnTo: HTMLElement | null = null;
  let anchorEl: HTMLElement | null = null;

  // -- storage -------------------------------------------------------------

  function load(): Saved {
    try {
      const raw = store()?.getItem(TOOL_SETTINGS_KEY);
      if (!raw) return {};
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Saved) : {};
    } catch {
      return {};
    }
  }

  function save(id: ToolId): void {
    const snap = snapshot(id);
    if (!snap) return;
    try {
      const all = load();
      all[id] = snap;
      store()?.setItem(TOOL_SETTINGS_KEY, JSON.stringify(all));
    } catch {
      /* storage unavailable: settings still apply for this session */
    }
  }

  function resolve(id: ToolId): unknown {
    if (id === 'geo') return shapeTool;
    const viaHost = opts.getTool?.(id);
    if (viaHost) return viaHost;
    const viaGet = (tools as unknown as { get?: (i: ToolId) => unknown }).get?.(id);
    if (viaGet) return viaGet;
    return tools.currentId === id ? tools.current : undefined;
  }

  function snapshot(id: ToolId): Record<string, unknown> | null {
    const t = resolve(id);
    if (id === 'draw' || id === 'highlighter') {
      if (!isDraw(t)) return null;
      const s = t.style;
      const out: Record<string, unknown> = {};
      for (const k of ['stroke', 'strokeWidth', 'smoothing', 'thinning', 'taper'] as const) if (s[k] !== undefined) out[k] = s[k];
      return out;
    }
    if (id === 'eraser') return isEraser(t) ? { mode: t.mode } : null;
    if (id === 'arrow') return isArrow(t) ? { routing: t.routing } : null;
    if (id === 'geo') return { kind: shapeTool.kind };
    return null;
  }

  function applySaved(only?: ToolId): void {
    const all = load();
    const ids: ToolId[] = only ? [only] : ['draw', 'highlighter', 'eraser', 'arrow', 'geo'];
    for (const id of ids) {
      if (applied.has(id)) continue;
      const t = resolve(id);
      if (!t) continue;
      applied.add(id);
      const s = sanitiseSaved(id, all[id]);
      if (Object.keys(s).length === 0) continue;
      try {
        if (id === 'draw' || id === 'highlighter') {
          if (isDraw(t)) t.setStyle(s);
        } else if (id === 'eraser') {
          if (isEraser(t) && s.mode) t.setMode(s.mode as 'object' | 'slice');
        } else if (id === 'arrow') {
          if (isArrow(t) && s.routing) t.routing = s.routing as string;
        } else if (id === 'geo') {
          const k = s.kind as GeoKind;
          if (opts.geoKinds.some((g) => g.kind === k)) shapeTool.setKind(k);
        }
      } catch {
        /* a tool refusing a saved value must not break startup */
      }
    }
    if (!only) opts.onChange?.();
  }

  function changed(id: ToolId): void {
    save(id);
    opts.onChange?.();
  }

  // -- DOM helpers -----------------------------------------------------------

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function section(title: string, labelId?: string): { root: HTMLElement; head: HTMLElement } {
    const root = el('div', 'sl-tset-sec');
    const head = el('div', 'sl-tset-label', title);
    if (labelId) head.id = labelId;
    root.append(head);
    return { root, head };
  }

  function radioGroup<T extends string>(
    label: string,
    items: readonly { v: T; label: string; content: () => Node; title?: string }[],
    get: () => string,
    set: (v: T) => void,
    cls: string
  ): HTMLElement {
    const group = el('div', `sl-tset-group ${cls}`);
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', label);
    const btns: HTMLButtonElement[] = [];
    const sync = (): void => {
      const cur = get();
      items.forEach((it, i) => {
        const on = it.v === cur;
        const b = btns[i] as HTMLButtonElement;
        b.setAttribute('aria-checked', String(on));
        b.classList.toggle('is-on', on);
      });
    };
    items.forEach((it) => {
      const b = el('button', 'sl-tset-opt');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-label', it.label);
      b.title = it.title ?? it.label;
      b.dataset.value = it.v;
      b.append(it.content());
      b.addEventListener('click', () => {
        set(it.v);
        sync();
      });
      btns.push(b);
      group.append(b);
    });
    group.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const i = btns.indexOf(document.activeElement as HTMLButtonElement);
      if (i < 0) return;
      e.preventDefault();
      e.stopPropagation();
      const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
      btns[(i + d + btns.length) % btns.length]?.focus();
    });
    sync();
    return group;
  }

  const colourOf = (stroke: string | undefined): string => {
    if (!stroke) return 'currentColor';
    if (stroke.startsWith('t:')) return `var(--t-${stroke.slice(2)})`;
    return stroke;
  };

  // -- per-tool bodies -------------------------------------------------------

  function drawBody(id: ToolId, t: DrawLike, body: HTMLElement): void {
    const highlighter = id === 'highlighter';
    const s = (): DrawLike['style'] => t.style;
    const apply = (partial: Record<string, unknown>): void => {
      t.setStyle(partial);
      changed(id);
      refreshPreview();
    };

    // Preview
    const prev = el('div', 'sl-tset-preview');
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 216 40');
    svg.setAttribute('class', 'sl-tset-preview-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Stroke preview');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M10 26C32 6 50 36 74 20S114 8 138 22 186 32 206 12');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    prev.append(svg);
    body.append(prev);
    function refreshPreview(): void {
      const w = WIDTHS.find((x) => x.v === s().strokeWidth) ?? (WIDTHS[1] as (typeof WIDTHS)[number]);
      path.style.stroke = colourOf(s().stroke);
      path.setAttribute('stroke-width', String(w.line));
      path.style.opacity = highlighter ? '0.45' : '1';
    }

    // Colour
    const colour = section('Colour');
    const swatchRow = el('div', 'sl-tset-swatches');
    swatchRow.setAttribute('role', 'group');
    swatchRow.setAttribute('aria-label', 'Colour');
    const swatches: { name: string; b: HTMLButtonElement }[] = [];
    for (const name of PALETTE_TOKENS) {
      if (name === 'transparent') continue;
      const b = el('button', 'sl-tset-swatch');
      b.type = 'button';
      b.style.setProperty('--sw', `var(--t-${name})`);
      b.setAttribute('aria-label', `Colour ${name}`);
      b.title = name;
      b.addEventListener('click', () => {
        apply({ stroke: `t:${name}` });
        syncColour();
      });
      swatchRow.append(b);
      swatches.push({ name, b });
    }
    const customWrap = el('label', 'sl-tset-custom');
    const customText = el('span', undefined, 'Custom');
    const custom = el('input');
    custom.type = 'color';
    custom.setAttribute('aria-label', 'Custom colour');
    custom.addEventListener('input', () => {
      apply({ stroke: custom.value });
      syncColour();
    });
    customWrap.append(customText, custom);
    function syncColour(): void {
      const cur = s().stroke;
      for (const { name, b } of swatches) b.setAttribute('aria-pressed', String(cur === `t:${name}`));
      if (typeof cur === 'string' && /^#[0-9a-fA-F]{6}$/.test(cur)) custom.value = cur.toLowerCase();
    }
    colour.root.append(swatchRow, customWrap);
    body.append(colour.root);

    // Size
    const size = section('Size');
    size.root.append(
      radioGroup(
        'Size',
        WIDTHS.map((w) => ({
          v: w.v,
          label: `Size ${w.label}`,
          title: w.label,
          content: () => {
            const dot = el('span', 'sl-tset-dot');
            dot.style.width = dot.style.height = `${w.dot}px`;
            return dot;
          },
        })),
        () => String(s().strokeWidth),
        (v) => apply({ strokeWidth: v }),
        'sl-tset-sizes'
      )
    );
    body.append(size.root);

    // Sliders
    const slider = (label: string, key: 'smoothing' | 'thinning', hint: string): void => {
      if (typeof s()[key] !== 'number') return;
      const row = el('div', 'sl-tset-sec');
      const lid = `sl-tset-${++uid}`;
      const head = el('div', 'sl-tset-row');
      const lab = el('label', 'sl-tset-label', label);
      lab.htmlFor = lid;
      const val = el('span', 'sl-tset-value');
      head.append(lab, val);
      const input = el('input', 'sl-tset-range');
      input.type = 'range';
      input.id = lid;
      input.min = '0';
      input.max = '100';
      input.step = '1';
      input.title = hint;
      const show = (): void => {
        const n = Math.round(((s()[key] as number) ?? 0) * 100);
        input.value = String(n);
        val.textContent = `${n}%`;
        input.setAttribute('aria-valuetext', `${n} percent`);
      };
      input.addEventListener('input', () => {
        apply({ [key]: Number(input.value) / 100 });
        show();
      });
      show();
      row.append(head, input);
      body.append(row);
    };
    slider('Smoothing', 'smoothing', 'Steadies the line against hand wobble');
    slider('Pressure', 'thinning', 'How much speed and pressure change the width; 0 is uniform');

    // Taper
    if (typeof s().taper === 'boolean') {
      const row = el('label', 'sl-tset-toggle');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.setAttribute('role', 'switch');
      cb.checked = !!s().taper;
      cb.addEventListener('change', () => apply({ taper: cb.checked }));
      row.append(cb, el('span', undefined, 'Taper start and end'));
      body.append(row);
    }

    syncColour();
    refreshPreview();
  }

  function eraserBody(id: ToolId, t: EraserLike, body: HTMLElement): void {
    const sec = section('Erase');
    sec.root.append(
      radioGroup(
        'Eraser mode',
        [
          { v: 'object' as const, label: 'Whole strokes', content: () => el('span', 'sl-tset-opt-text', 'Whole strokes') },
          { v: 'slice' as const, label: 'Partial (cut through)', content: () => el('span', 'sl-tset-opt-text', 'Partial (cut through)') },
        ],
        () => t.mode,
        (v) => {
          t.setMode(v);
          changed(id);
        },
        'sl-tset-stack'
      ),
      el('p', 'sl-tset-note', 'Whole strokes removes any stroke you touch. Partial cuts only the part you drag over.')
    );
    body.append(sec.root);
  }

  function arrowBody(id: ToolId, t: ArrowLike, body: HTMLElement): void {
    const sec = section('Routing');
    sec.root.append(
      radioGroup(
        'Arrow routing',
        ROUTINGS.map((r) => ({
          v: r.v,
          label: r.label,
          content: () => {
            const f = el('span', 'sl-tset-opt-stack');
            f.append(svgIcon(r.icon), el('span', undefined, r.label));
            return f;
          },
        })),
        () => t.routing,
        (v) => {
          t.routing = v;
          changed(id);
        },
        'sl-tset-routes'
      )
    );
    body.append(sec.root);
  }

  function geoBody(id: ToolId, body: HTMLElement): void {
    const sec = section('Shape');
    const grid = radioGroup(
      'Shape kind',
      opts.geoKinds.map((g) => ({
        v: g.kind,
        label: g.label,
        title: g.key ? `${g.label} (${g.key})` : g.label,
        content: () => svgIcon(g.icon),
      })),
      () => shapeTool.kind,
      (v) => {
        shapeTool.setKind(v as GeoKind);
        tools.setTool('geo');
        changed(id);
      },
      'sl-tset-geos'
    );
    sec.root.append(grid);
    body.append(sec.root);
  }

  // -- open / close -----------------------------------------------------------

  function build(id: ToolId): HTMLElement {
    const spec = opts.specs.find((s) => s.id === id);
    const label = spec?.label ?? id;
    const root = el('div', 'sl-tset');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', `${label} settings`);
    root.tabIndex = -1;
    root.dataset.tool = id;

    const head = el('div', 'sl-tset-head');
    if (spec?.icon) head.append(svgIcon(spec.icon, 'sl-icon sl-tset-headicon'));
    head.append(el('span', 'sl-tset-title', label));
    if (spec) head.append(el('kbd', 'sl-tset-kbd', spec.key));
    const x = el('button', 'sl-tset-close');
    x.type = 'button';
    x.setAttribute('aria-label', `Close ${label} settings`);
    x.append(svgIcon('M6 6l12 12 M18 6L6 18'));
    x.addEventListener('click', () => close(true));
    head.append(x);
    root.append(head);

    const body = el('div', 'sl-tset-body');
    const t = resolve(id);
    let hasControls = true;
    if ((id === 'draw' || id === 'highlighter') && isDraw(t)) drawBody(id, t, body);
    else if (id === 'eraser' && isEraser(t)) eraserBody(id, t, body);
    else if (id === 'arrow' && isArrow(t)) arrowBody(id, t, body);
    else if (id === 'geo') geoBody(id, body);
    else hasControls = false;

    if (!hasControls) {
      body.append(el('p', 'sl-tset-note', spec?.desc ?? 'This tool has no settings.'));
      if (spec?.desc) body.append(el('p', 'sl-tset-note sl-tset-muted', 'No options to adjust.'));
    }
    root.append(body);

    root.addEventListener('keydown', (e) => {
      // Nothing typed here may reach canvas shortcuts.
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        close(true);
      }
    });
    root.addEventListener('contextmenu', (e) => e.stopPropagation());
    root.addEventListener('focusout', (e) => {
      const to = e.relatedTarget as Node | null;
      if (to && !root.contains(to) && !(anchorEl && anchorEl.contains(to))) close(false);
    });
    return root;
  }

  const onPointerDown = (e: Event): void => {
    const t = e.target as Node | null;
    if (panel && t && panel.contains(t)) return;
    close(false);
  };
  const onResize = (): void => close(false);

  function open(id: ToolId, anchor: HTMLElement): void {
    close(false);
    applySaved(id);
    anchorEl = anchor;
    returnTo = anchor;
    current = id;
    panel = build(id);
    panel.style.left = '0px';
    panel.style.top = '0px';
    panel.dataset.measuring = 'true';
    container.appendChild(panel);
    const size = panel.getBoundingClientRect();
    delete panel.dataset.measuring;
    const r = anchor.getBoundingClientRect();
    const place = placeMenu({
      anchor: { x: r.left, y: r.top, w: r.width, h: r.height },
      size: { w: size.width, h: size.height },
      viewport: { w: window.innerWidth, h: window.innerHeight },
      axis: 'x',
      gap: 10,
    });
    panel.style.left = `${Math.round(place.x)}px`;
    panel.style.top = `${Math.round(place.y)}px`;
    if (place.maxHeight !== null) panel.style.maxHeight = `${Math.floor(place.maxHeight)}px`;
    panel.dataset.open = 'true';
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    const first = panel.querySelector<HTMLElement>('.sl-tset-body button, .sl-tset-body input');
    (first ?? panel).focus({ preventScroll: true });
  }

  function close(restoreFocus = true): void {
    if (!panel) return;
    const p = panel;
    const back = returnTo;
    panel = null;
    current = null;
    returnTo = null;
    document.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('resize', onResize);
    anchorEl = null;
    p.remove();
    if (restoreFocus && back && back.isConnected) back.focus({ preventScroll: true });
  }

  return {
    get el() {
      return panel;
    },
    get isOpen() {
      return panel !== null;
    },
    get openFor() {
      return current;
    },
    open,
    close,
    applySaved,
    destroy() {
      close(false);
    },
  };
}
