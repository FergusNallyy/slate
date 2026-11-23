/**
 * Tool rail: the vertical tool palette.
 *
 * Opt-in: nothing happens until a host calls `mountToolbar`. The DOM is built
 * once; tool changes only toggle classes and ARIA state on existing buttons.
 *
 * Interaction: a WAI-ARIA toolbar (one tab stop, arrow keys move between
 * tools). The shapes tool has a flyout of the 12 geo kinds; click the shapes
 * button again (or press ArrowRight / Enter on it while active) to open it.
 */

import type { GeoKind, ToolId } from '@/core/types';
import type { Editor } from '@/editor';
import type { ToolManager } from '@/tools/ToolManager';
import { createMenu, svgIcon, type MenuHandle } from './context-menu';
import { mountToolSettings, type ToolSettingsHandle } from './tool-settings';
import './chrome.css';

const SETTINGS_HINT = 'Right-click for settings';
const LONG_PRESS_MS = 500;

export interface ToolSpec {
  id: ToolId;
  label: string;
  /** Single-key shortcut, as handled by the host's global keys. */
  key: string;
  icon: string;
  /** Appended to the tooltip. */
  hint?: string;
  /** One line shown in the settings popover of tools that have no options. */
  desc?: string;
}

/**
 * Tool icons: original 24x24 stroke drawings (stroke/width/caps come from CSS).
 * Each path group starts with ' M' so `svgIcon` can split it.
 */
export const TOOL_GROUPS: ToolSpec[][] = [
  [
    {
      id: 'select',
      label: 'Select',
      key: 'V',
      // Pointer arrow with a short tail.
      icon: 'M5.5 3.5l13 6.3-5.6 1.6 3.4 5.6-2.4 1.4-3.3-5.6-4.1 4z',
      desc: 'Click to pick shapes, drag to box-select, then move, resize or rotate them.',
    },
    {
      id: 'hand',
      label: 'Pan',
      key: 'H',
      // Open hand: four fingers, thumb, palm.
      icon: 'M8 14V6.5a1.5 1.5 0 013 0V11 M11 11V4.5a1.5 1.5 0 013 0V11 M14 11V6a1.5 1.5 0 013 0v5 M17 11V8.5a1.5 1.5 0 013 0V15a6 6 0 01-6 6h-1.2a6 6 0 01-4.7-2.3L4.4 14.8a1.5 1.5 0 012.3-1.9L8 14.5',
      hint: 'or hold Space',
      desc: 'Drag the canvas to move around. Scroll or pinch to zoom.',
    },
  ],
  [
    {
      id: 'draw',
      label: 'Pen',
      key: 'P',
      // Pencil above a drawn squiggle.
      icon: 'M16.5 3.5l4 4L9 19l-5 1 1-5z M14 6l4 4 M11 21.5c1.3-1.8 2.6-1.8 3.5 0s2.3 1.8 3.5 0 2.2-1.6 3-.6',
    },
    {
      id: 'highlighter',
      label: 'Highlighter',
      key: 'I',
      // Chisel-tip marker with a swipe underneath.
      icon: 'M14.5 3.5l6 6-7.5 7.5-6-6z M7 11l-1.2 5.5L3.5 19h5.2l2.3-1.8 M13.5 21h7',
    },
    {
      id: 'eraser',
      label: 'Eraser',
      key: 'E',
      // Angled eraser block, split into rubber and sleeve, over a ground line.
      icon: 'M5.5 14.5l8.6-8.6a2 2 0 012.8 0l3.2 3.2a2 2 0 010 2.8L12.5 19.5H8L5.5 17a2 2 0 010-2.5z M9.7 10.3l7 7 M12.5 19.5H21',
    },
  ],
  [
    { id: 'geo', label: 'Shapes', key: 'R', icon: '', hint: 'click again for more' },
    {
      id: 'arrow',
      label: 'Arrow',
      key: 'A',
      // Diagonal shaft with an open arrowhead.
      icon: 'M4.5 19.5L19 5 M9.5 5H19v9.5',
    },
    {
      id: 'text',
      label: 'Text',
      key: 'T',
      // A capital T.
      icon: 'M5 7V5h14v2 M12 5v14 M9 19h6',
    },
    {
      id: 'note',
      label: 'Sticky note',
      key: 'N',
      // Note with a folded bottom-right corner and two lines of writing.
      icon: 'M5 4h14v10.5L13.5 20H5z M13.5 20v-4a1.5 1.5 0 011.5-1.5h4 M8.5 8.5h7 M8.5 12h3.5',
      desc: 'Click to drop a sticky note, then type. Notes grow with their text.',
    },
    {
      id: 'frame',
      label: 'Frame',
      key: 'F',
      // Crop-mark corners: a frame is a region you lay content onto.
      icon: 'M6 2.5v13a2.5 2.5 0 002.5 2.5h13 M2.5 6h13A2.5 2.5 0 0118 8.5v13',
      desc: 'Drag out a frame to group and present a region. Shapes dropped inside move with it.',
    },
    {
      id: 'image',
      label: 'Image',
      key: 'U',
      // Picture: border, sun, mountains.
      icon: 'M4 4h16a1 1 0 011 1v14a1 1 0 01-1 1H4a1 1 0 01-1-1V5a1 1 0 011-1z M9 7.5a1.5 1.5 0 100 3 1.5 1.5 0 000-3z M3 17l5.5-5.5 4 4 3-3L21 18',
      desc: 'Choose an image file to place on the canvas. You can also paste or drop images.',
    },
  ],
  [
    {
      id: 'laser',
      label: 'Laser pointer',
      key: 'L',
      // Pointer body with a glowing dot and rays.
      icon: 'M3.5 20.5l9-9 M16 8.2a2.2 2.2 0 100 4.4 2.2 2.2 0 000-4.4z M16 3v2 M16 16v2 M10 10.4h2 M20 10.4h2 M11.8 6.2l1.3 1.3 M20.2 6.2l-1.3 1.3',
      desc: 'Hold and drag to point at things. The trail fades away and nothing is saved.',
    },
    {
      id: 'measure',
      label: 'Measure',
      key: 'M',
      // Diagonal ruler with graduated ticks.
      icon: 'M3.5 16.5l13-13 4 4-13 13z M6.5 13.5l2 2 M9.5 10.5l1.5 1.5 M12.5 7.5l2 2 M3.5 16.5l1 1',
      desc: 'Drag between two points to read the distance and angle.',
    },
    {
      id: 'eyedropper',
      label: 'Pick style',
      key: 'C',
      // Pipette: bulb at top right, tube running down to the tip.
      icon: 'M15.2 6.2l2.6 2.6 M16.5 3.6a2 2 0 012.9 0l1 1a2 2 0 010 2.9L18 10 14 6z M14.8 7.2L5.5 16.5 4.5 20l3.5-1 9.3-9.3',
      desc: 'Click a shape to copy its colours and line style onto the next shapes you draw.',
    },
  ],
];

/** Tools that get a settings panel with real controls. */
export const TOOLS_WITH_SETTINGS: ReadonlySet<ToolId> = new Set<ToolId>(['draw', 'highlighter', 'eraser', 'arrow', 'geo']);

export const GEO_KINDS: { kind: GeoKind; label: string; key?: string; icon: string }[] = [
  { kind: 'rect', label: 'Rectangle', key: 'R', icon: 'M4 6h16v12H4z' },
  { kind: 'roundRect', label: 'Rounded rectangle', icon: 'M7 6h10a3 3 0 013 3v6a3 3 0 01-3 3H7a3 3 0 01-3-3V9a3 3 0 013-3z' },
  { kind: 'ellipse', label: 'Ellipse', key: 'O', icon: 'M12 5a8 7 0 100 14 8 7 0 100-14z' },
  { kind: 'triangle', label: 'Triangle', icon: 'M12 5l8 14H4z' },
  { kind: 'diamond', label: 'Diamond', key: 'D', icon: 'M12 4l8 8-8 8-8-8z' },
  { kind: 'pentagon', label: 'Pentagon', icon: 'M12 4l8 6-3 10H7L4 10z' },
  { kind: 'hexagon', label: 'Hexagon', icon: 'M8 5h8l4 7-4 7H8l-4-7z' },
  { kind: 'star', label: 'Star', icon: 'M12 4l2.4 5 5.6.7-4.1 3.8 1.1 5.5L12 16.3 7 19l1.1-5.5L4 9.7 9.6 9z' },
  { kind: 'cloud', label: 'Cloud', icon: 'M7 18a4 4 0 01-.5-8A5.5 5.5 0 0117 8.5 4.5 4.5 0 0117 18z' },
  { kind: 'cylinder', label: 'Cylinder', icon: 'M5 7c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3z M5 7v10c0 1.7 3.1 3 7 3s7-1.3 7-3V7' },
  { kind: 'blockArrow', label: 'Block arrow', icon: 'M3 9h10V5l8 7-8 7v-4H3z' },
  { kind: 'speechBubble', label: 'Speech bubble', icon: 'M4 5h16v11H11l-4 4v-4H4z' },
];

/** Tooltip text for a tool: name, shortcut, optional hint. Pure. */
export function toolTitle(spec: Pick<ToolSpec, 'label' | 'key' | 'hint'>): string {
  return `${spec.label} (${spec.key})${spec.hint ? ` — ${spec.hint}` : ''}`;
}

/** Just what the rail needs from the shape tool. */
export interface ShapeKindControl {
  readonly kind: GeoKind;
  setKind(kind: GeoKind): void;
}

export interface ToolbarOptions {
  /**
   * Resolve a registered tool by id (e.g. `(id) => registry.get(id)`). Lets the
   * settings popover restore saved settings for tools that are not active yet.
   * Without it, a tool's settings apply the first time it becomes active.
   */
  getTool?: (id: ToolId) => unknown;
  /** Storage override (tests). */
  storage?: () => Pick<Storage, 'getItem' | 'setItem'> | null;
}

export interface ToolbarHandle {
  readonly el: HTMLElement;
  /** The flyout menu, exposed for tests and hosts. */
  readonly shapeMenu: MenuHandle;
  /** The right-click settings popover. */
  readonly settings: ToolSettingsHandle;
  destroy(): void;
}

export function mountToolbar(
  parent: HTMLElement,
  editor: Editor,
  tools: ToolManager,
  shapeTool: ShapeKindControl,
  opts: ToolbarOptions = {}
): ToolbarHandle {
  const rail = document.createElement('div');
  rail.className = 'sl-rail';

  const scroller = document.createElement('div');
  scroller.className = 'sl-rail-scroll';
  scroller.setAttribute('role', 'toolbar');
  scroller.setAttribute('aria-label', 'Tools');
  scroller.setAttribute('aria-orientation', 'vertical');
  rail.appendChild(scroller);

  const buttons = new Map<ToolId, HTMLButtonElement>();
  const order: HTMLButtonElement[] = [];
  let shapeIcon: HTMLSpanElement | null = null;
  let shownKind: GeoKind | null = null;

  TOOL_GROUPS.forEach((group, gi) => {
    if (gi > 0) {
      const sep = document.createElement('div');
      sep.className = 'sl-rail-sep';
      sep.setAttribute('role', 'separator');
      sep.setAttribute('aria-orientation', 'horizontal');
      scroller.appendChild(sep);
    }
    for (const spec of group) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sl-rail-btn';
      b.dataset.tool = spec.id;
      b.tabIndex = -1;
      const configurable = TOOLS_WITH_SETTINGS.has(spec.id);
      b.title = configurable ? `${toolTitle(spec)} — ${SETTINGS_HINT}` : toolTitle(spec);
      if (configurable) b.dataset.hasSettings = 'true';
      b.setAttribute('aria-label', spec.label);
      b.setAttribute('aria-keyshortcuts', spec.key);
      b.setAttribute('aria-pressed', 'false');
      if (spec.id === 'geo') {
        b.setAttribute('aria-haspopup', 'menu');
        b.setAttribute('aria-expanded', 'false');
        shapeIcon = document.createElement('span');
        shapeIcon.className = 'sl-rail-glyph';
        b.appendChild(shapeIcon);
        const caret = document.createElement('span');
        caret.className = 'sl-rail-caret';
        caret.setAttribute('aria-hidden', 'true');
        b.appendChild(caret);
      } else {
        b.appendChild(svgIcon(spec.icon));
      }
      scroller.appendChild(b);
      buttons.set(spec.id, b);
      order.push(b);
    }
  });

  // -- shape flyout -------------------------------------------------------
  const geoButton = buttons.get('geo') as HTMLButtonElement;

  const shapeMenu = createMenu({
    label: 'Shapes',
    entries: GEO_KINDS.map((g) => ({
      kind: 'item' as const,
      id: `geo:${g.kind}`,
      label: g.label,
      icon: g.icon,
      role: 'menuitemradio' as const,
      ...(g.key ? { shortcut: g.key } : {}),
      run: () => {
        shapeTool.setKind(g.kind);
        tools.setTool('geo');
        sync();
      },
      state: () => ({ checked: shapeTool.kind === g.kind }),
    })),
    onClose: () => geoButton.setAttribute('aria-expanded', 'false'),
  });

  function openFlyout(focus: 'first' | 'menu'): void {
    const r = geoButton.getBoundingClientRect();
    geoButton.setAttribute('aria-expanded', 'true');
    shapeMenu.open(
      { x: r.left, y: r.top, w: r.width, h: r.height },
      { axis: 'x', gap: 8, focus, returnFocus: geoButton, ignore: geoButton }
    );
    // Start on the current kind so the arrow keys feel anchored.
    const cur = shapeMenu.itemEls().find((e) => e.getAttribute('aria-checked') === 'true');
    if (cur && focus === 'first') cur.focus();
  }

  // -- state --------------------------------------------------------------

  function sync(): void {
    const current = tools.currentId;
    for (const [id, b] of buttons) {
      const active = id === current;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', String(active));
    }
    const kind = shapeTool.kind;
    if (kind !== shownKind && shapeIcon) {
      shownKind = kind;
      const def = GEO_KINDS.find((g) => g.kind === kind) ?? (GEO_KINDS[0] as (typeof GEO_KINDS)[number]);
      shapeIcon.replaceChildren(svgIcon(def.icon));
      geoButton.title = `Shapes: ${def.label} (R) — click again for more. ${SETTINGS_HINT}`;
      geoButton.setAttribute('aria-label', `Shapes, ${def.label}`);
    }
    // Roving tabindex: the active tool is the single tab stop.
    const stop = buttons.get(current) ?? (order[0] as HTMLButtonElement);
    const keep = order.includes(document.activeElement as HTMLButtonElement) ? (document.activeElement as HTMLButtonElement) : stop;
    for (const b of order) b.tabIndex = b === keep ? 0 : -1;
  }

  // -- settings popover ---------------------------------------------------

  const settings = mountToolSettings({
    tools,
    shapeTool,
    specs: TOOL_GROUPS.flat(),
    geoKinds: GEO_KINDS,
    ...(opts.getTool ? { getTool: opts.getTool } : {}),
    ...(opts.storage ? { storage: opts.storage } : {}),
    onChange: () => sync(),
  });

  function openSettings(b: HTMLButtonElement): void {
    const id = b.dataset.tool as ToolId;
    shapeMenu.close(false);
    if (tools.currentId !== id) tools.setTool(id);
    sync();
    settings.open(id, b);
  }

  const unsub = tools.subscribe((id) => {
    settings.applySaved(id);
    sync();
  });
  settings.applySaved();

  let suppressClick = false;
  let pressTimer = 0;
  let pressAt: { x: number; y: number } | null = null;
  const cancelPress = (): void => {
    window.clearTimeout(pressTimer);
    pressAt = null;
  };

  scroller.addEventListener('contextmenu', (e) => {
    const b = (e.target as HTMLElement).closest('.sl-rail-btn') as HTMLButtonElement | null;
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    openSettings(b);
  });

  // Touch / pen: long-press opens the same popover.
  scroller.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const b = (e.target as HTMLElement).closest('.sl-rail-btn') as HTMLButtonElement | null;
    if (!b) return;
    cancelPress();
    pressAt = { x: e.clientX, y: e.clientY };
    pressTimer = window.setTimeout(() => {
      pressAt = null;
      suppressClick = true;
      openSettings(b);
    }, LONG_PRESS_MS);
  });
  scroller.addEventListener('pointermove', (e) => {
    if (pressAt && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) > 8) cancelPress();
  });
  scroller.addEventListener('pointerup', cancelPress);
  scroller.addEventListener('pointercancel', cancelPress);

  scroller.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('.sl-rail-btn') as HTMLButtonElement | null;
    if (!b) return;
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    const id = b.dataset.tool as ToolId;
    if (id === 'geo') {
      if (tools.currentId === 'geo') {
        if (shapeMenu.isOpen) shapeMenu.close(true);
        else openFlyout(e.detail === 0 ? 'first' : 'menu');
        return;
      }
      tools.setTool('geo');
    } else {
      tools.setTool(id);
    }
    sync();
    // A mouse click hands the keyboard back to the canvas; keyboard users keep
    // their place in the rail so they can keep arrowing.
    if (e.detail > 0) editor.host.focus();
  });

  scroller.addEventListener('keydown', (e) => {
    const t = (e.target as HTMLElement).closest('.sl-rail-btn') as HTMLButtonElement | null;
    if (!t) return;
    const i = order.indexOf(t);
    let next = -1;
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      e.stopPropagation();
      openSettings(t);
      return;
    }
    if (e.key === 'ArrowDown') next = (i + 1) % order.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + order.length) % order.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = order.length - 1;
    else if (e.key === 'Escape') {
      editor.host.focus();
      e.preventDefault();
      return;
    } else if (e.key === 'ArrowRight' && t === geoButton) {
      e.preventDefault();
      if (tools.currentId !== 'geo') tools.setTool('geo');
      openFlyout('first');
      return;
    }
    if (next >= 0) {
      e.preventDefault();
      for (const b of order) b.tabIndex = -1;
      const n = order[next] as HTMLButtonElement;
      n.tabIndex = 0;
      n.focus();
    }
  });

  // The flyout must follow the rail when the user scrolls it.
  scroller.addEventListener('scroll', () => shapeMenu.close(false), { passive: true });

  sync();
  parent.appendChild(rail);

  return {
    el: rail,
    shapeMenu,
    settings,
    destroy() {
      unsub();
      cancelPress();
      settings.destroy();
      shapeMenu.destroy();
      rail.remove();
    },
  };
}
