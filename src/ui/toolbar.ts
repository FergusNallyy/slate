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
import './chrome.css';

export interface ToolSpec {
  id: ToolId;
  label: string;
  /** Single-key shortcut, as handled by the host's global keys. */
  key: string;
  icon: string;
  /** Appended to the tooltip. */
  hint?: string;
}

export const TOOL_GROUPS: ToolSpec[][] = [
  [
    { id: 'select', label: 'Select', key: 'V', icon: 'M5 3l14 7-6 2-2 6z' },
    { id: 'hand', label: 'Pan', key: 'H', icon: 'M8 13V6a1.5 1.5 0 013 0v5 M11 5a1.5 1.5 0 013 0v6 M14 7.5a1.5 1.5 0 013 0V15a6 6 0 01-6 6h-1a6 6 0 01-5-2.7L4 14a1.5 1.5 0 012.3-1.8L8 14', hint: 'or hold Space' },
  ],
  [
    { id: 'draw', label: 'Pen', key: 'P', icon: 'M4 20l1-4L16 5a2.1 2.1 0 013 3L8 19z M14 7l3 3' },
    { id: 'highlighter', label: 'Highlighter', key: 'I', icon: 'M14 4l6 6-8 8-6-6z M6 12l-2 6 2 2 6-2 M4 21h6' },
    { id: 'eraser', label: 'Eraser', key: 'E', icon: 'M7 20h12 M5.5 14.5l8-8a2 2 0 013 0l2 2a2 2 0 010 3L11 19H8l-2.5-2.5a2 2 0 010-2z' },
  ],
  [
    { id: 'geo', label: 'Shapes', key: 'R', icon: '', hint: 'click again for more' },
    { id: 'arrow', label: 'Arrow', key: 'A', icon: 'M5 19L19 5 M9 5h10v10' },
    { id: 'text', label: 'Text', key: 'T', icon: 'M5 6V4h14v2 M12 4v16 M9 20h6' },
    { id: 'note', label: 'Sticky note', key: 'N', icon: 'M5 4h14v10l-6 6H5z M13 20v-6h6' },
    { id: 'frame', label: 'Frame', key: 'F', icon: 'M7 3v18 M17 3v18 M3 7h18 M3 17h18' },
    { id: 'image', label: 'Image', key: 'U', icon: 'M3 5h18v14H3z M3 16l5-5 4 4 3-3 6 6 M9 9.5h.01' },
  ],
  [
    { id: 'laser', label: 'Laser pointer', key: 'L', icon: 'M12 10a2 2 0 100 4 2 2 0 000-4z M12 3v3 M12 18v3 M3 12h3 M18 12h3' },
    { id: 'measure', label: 'Measure', key: 'M', icon: 'M3 15L15 3l6 6L9 21z M8 10l2 2 M11 7l2 2 M5 13l2 2' },
    { id: 'eyedropper', label: 'Pick style', key: 'C', icon: 'M14 7l3 3 M16 4l4 4-2 2-4-4z M14 8L5 17v3h3l9-9' },
  ],
];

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

export interface ToolbarHandle {
  readonly el: HTMLElement;
  /** The flyout menu, exposed for tests and hosts. */
  readonly shapeMenu: MenuHandle;
  destroy(): void;
}

export function mountToolbar(
  parent: HTMLElement,
  editor: Editor,
  tools: ToolManager,
  shapeTool: ShapeKindControl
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
      b.title = toolTitle(spec);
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
      geoButton.title = `Shapes: ${def.label} (R) — click again for more`;
      geoButton.setAttribute('aria-label', `Shapes, ${def.label}`);
    }
    // Roving tabindex: the active tool is the single tab stop.
    const stop = buttons.get(current) ?? (order[0] as HTMLButtonElement);
    const keep = order.includes(document.activeElement as HTMLButtonElement) ? (document.activeElement as HTMLButtonElement) : stop;
    for (const b of order) b.tabIndex = b === keep ? 0 : -1;
  }

  const unsub = tools.subscribe(sync);

  scroller.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('.sl-rail-btn') as HTMLButtonElement | null;
    if (!b) return;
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

  geoButton.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openFlyout('menu');
  });

  // The flyout must follow the rail when the user scrolls it.
  scroller.addEventListener('scroll', () => shapeMenu.close(false), { passive: true });

  sync();
  parent.appendChild(rail);

  return {
    el: rail,
    shapeMenu,
    destroy() {
      unsub();
      shapeMenu.destroy();
      rail.remove();
    },
  };
}
