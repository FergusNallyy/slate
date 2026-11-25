/**
 * Top bar: board title, history, camera navigation, tidy, zoom, theme, board
 * menu and the frame-dive breadcrumb.
 *
 * Opt-in: nothing happens until a host calls `mountTopbar`. The DOM is built
 * once. State (undo labels, zoom %, breadcrumb, title) is pushed into existing
 * nodes, coalesced to one update per frame, and only when a value changed.
 *
 * Disabled controls use `aria-disabled` rather than the `disabled` attribute so
 * they stay focusable and their tooltip can say what is missing.
 */

import type { Editor } from '@/editor';
import { scaleOf } from '@/core/camera';
import { MAX_SCALE, MIN_SCALE } from '@/core/camera';
import {
  createMenu,
  createEditActions,
  svgIcon,
  tidyEntries,
  CHROME_ICONS,
  type EditActions,
  type ExportFormat,
  type MenuEntry,
  type MenuHandle,
} from './context-menu';
import type { ExportScope } from '@/io/export';
import './chrome.css';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** "100%", "12.5%", "0.05%", "2.4k%", "1.0e+6%". Never wider than ~7 chars. */
export function formatZoom(scale: number): string {
  const pct = scale * 100;
  if (!Number.isFinite(pct) || pct <= 0) return '—';
  if (pct < 0.01 || pct >= 1e5) return `${pct.toExponential(1).replace('e+', 'e')}%`;
  if (pct < 1) return `${trimZero(pct.toFixed(2))}%`;
  if (pct < 10) return `${trimZero(pct.toFixed(1))}%`;
  if (pct < 1000) return `${Math.round(pct)}%`;
  return `${trimZero((pct / 1000).toFixed(1))}k%`;
}

function trimZero(s: string): string {
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

/** Next zoom stop in a direction, clamped to the camera's limits. */
export function stepZoom(scale: number, dir: 1 | -1, factor = 1.5): number {
  const next = dir === 1 ? scale * factor : scale / factor;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
}

export function undoTitle(label: string | null, can: boolean): string {
  return can ? `Undo${label ? ` ${label}` : ''} (Ctrl+Z)` : 'Nothing to undo';
}

export function redoTitle(label: string | null, can: boolean): string {
  return can ? `Redo${label ? ` ${label}` : ''} (Ctrl+Shift+Z)` : 'Nothing to redo';
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

export interface TopbarOptions {
  /** Called to rename the board. Default: sets `store.doc.title` and the page title. */
  onRename?: (name: string) => void;
  /** Show the board gallery. When omitted the menu item is disabled. */
  onShowBoards?: () => void;
  /** Override exports (e.g. a host saving through its own file dialog). */
  actions?: Partial<EditActions>;
  /** Where menus attach. Default document.body. */
  menuContainer?: HTMLElement;
}

export interface TopbarHandle {
  readonly el: HTMLElement;
  readonly zoomMenu: MenuHandle;
  readonly tidyMenu: MenuHandle;
  readonly boardMenu: MenuHandle;
  /** Force an immediate refresh (tests, hosts that mutate state off-bus). */
  update(): void;
  destroy(): void;
}

export function mountTopbar(parent: HTMLElement, editor: Editor, opts: TopbarOptions = {}): TopbarHandle {
  const actions = createEditActions(editor, opts.actions);
  const menuHost = opts.menuContainer ? { container: opts.menuContainer } : {};

  const bar = document.createElement('div');
  bar.className = 'sl-topbar';

  const mkGroup = (cls: string, label: string): HTMLElement => {
    const g = document.createElement('div');
    g.className = `sl-bar-group ${cls}`;
    g.setAttribute('role', 'group');
    g.setAttribute('aria-label', label);
    bar.appendChild(g);
    return g;
  };

  const iconButton = (label: string, icon: string, onClick: () => void): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sl-bar-btn';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.appendChild(svgIcon(icon));
    b.addEventListener('click', (e) => {
      if (b.getAttribute('aria-disabled') === 'true') return;
      onClick();
      if (e.detail > 0 && !b.hasAttribute('aria-haspopup')) editor.host.focus();
    });
    return b;
  };

  const setDisabled = (b: HTMLElement, disabled: boolean, title: string, label?: string): void => {
    if (disabled) b.setAttribute('aria-disabled', 'true');
    else b.removeAttribute('aria-disabled');
    if (b.title !== title) b.title = title;
    if (label !== undefined && b.getAttribute('aria-label') !== label) b.setAttribute('aria-label', label);
  };

  const openFrom = (menu: MenuHandle, trigger: HTMLElement, focus: 'first' | 'menu' | 'last'): void => {
    const r = trigger.getBoundingClientRect();
    trigger.setAttribute('aria-expanded', 'true');
    menu.open({ x: r.left, y: r.bottom, w: r.width, h: 0 }, { gap: 6, focus, returnFocus: trigger, ignore: trigger });
  };

  /** Wire a trigger button to a dropdown: click toggles, ArrowDown/Up open with focus. */
  const wireTrigger = (trigger: HTMLButtonElement, menu: MenuHandle): void => {
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('click', (e) => {
      if (menu.isOpen) menu.close(true);
      else openFrom(menu, trigger, e.detail === 0 ? 'first' : 'menu');
    });
    trigger.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!menu.isOpen) openFrom(menu, trigger, e.key === 'ArrowDown' ? 'first' : 'last');
      }
    });
  };
  const collapse = (trigger: HTMLElement) => (): void => trigger.setAttribute('aria-expanded', 'false');

  // -- left: board menu + title -------------------------------------------
  const left = mkGroup('sl-bar-left', 'Board');

  const boardBtn = iconButton('Board menu', CHROME_ICONS.more, () => undefined);
  const boardMenu = createMenu({
    label: 'Board',
    ...menuHost,
    onClose: collapse(boardBtn),
    entries: [
      {
        kind: 'item',
        id: 'boards',
        label: 'All boards…',
        run: () => opts.onShowBoards?.(),
        state: () => (opts.onShowBoards ? {} : { disabled: true, reason: 'The board gallery is not available here' }),
      },
      { kind: 'separator' },
      { kind: 'heading', label: 'Export board' },
      ...(['png', 'svg', 'json'] as ExportFormat[]).map((f): MenuEntry => ({
        kind: 'item',
        id: `export:${f}`,
        label: f === 'png' ? 'PNG image' : f === 'svg' ? 'SVG vector' : 'Slate file (JSON)',
        run: () => void actions.exportAs(f, { kind: 'board' } as ExportScope),
      })),
      { kind: 'separator' },
      {
        kind: 'item',
        id: 'export-selection',
        label: 'Export selection as PNG',
        run: () => void actions.exportAs('png', { kind: 'selection', ids: [...editor.selection.ids] }),
        state: () => (editor.selection.isEmpty ? { disabled: true, reason: 'Select something to export first' } : {}),
      },
    ],
  });
  wireTrigger(boardBtn, boardMenu);
  left.appendChild(boardBtn);

  const titleBtn = document.createElement('button');
  titleBtn.type = 'button';
  titleBtn.className = 'sl-title';
  titleBtn.title = 'Rename board (F2)';
  const titleText = document.createElement('span');
  titleBtn.appendChild(titleText);
  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'sl-title-input';
  titleInput.maxLength = 120;
  titleInput.setAttribute('aria-label', 'Board name');
  titleInput.hidden = true;
  left.append(titleBtn, titleInput);

  let editingTitle = false;
  const currentTitle = (): string => editor.store.doc.title;
  const beginRename = (): void => {
    editingTitle = true;
    titleInput.value = currentTitle();
    titleBtn.hidden = true;
    titleInput.hidden = false;
    titleInput.focus();
    titleInput.select();
  };
  const endRename = (commit: boolean, refocus: boolean): void => {
    if (!editingTitle) return;
    editingTitle = false;
    const next = titleInput.value.trim();
    titleInput.hidden = true;
    titleBtn.hidden = false;
    if (commit && next && next !== currentTitle()) {
      if (opts.onRename) opts.onRename(next);
      else {
        (editor.store.doc as { title: string }).title = next;
        document.title = `${next} — Slate`;
      }
    }
    update();
    if (refocus) titleBtn.focus();
  };
  titleBtn.addEventListener('click', beginRename);
  titleBtn.addEventListener('keydown', (e) => {
    if (e.key === 'F2') {
      e.preventDefault();
      beginRename();
    }
  });
  titleInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      endRename(true, true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      endRename(false, true);
    }
  });
  titleInput.addEventListener('blur', () => endRename(true, false));

  // -- centre: history + navigation + breadcrumb --------------------------
  const centre = mkGroup('sl-bar-centre', 'History and navigation');

  const undoBtn = iconButton('Undo', CHROME_ICONS.undo, () => editor.undo());
  const redoBtn = iconButton('Redo', CHROME_ICONS.redo, () => editor.redo());
  const backBtn = iconButton('Back', CHROME_ICONS.back, () => editor.goBack());
  const fwdBtn = iconButton('Forward', CHROME_ICONS.forward, () => editor.goForward());
  const sep = (): HTMLElement => {
    const s = document.createElement('span');
    s.className = 'sl-bar-sep';
    s.setAttribute('role', 'separator');
    s.setAttribute('aria-orientation', 'vertical');
    return s;
  };
  // "Find my work" is the get-me-un-lost button, so it is always one click
  // away rather than tucked in the zoom menu.
  const findBtn = document.createElement('button');
  findBtn.type = 'button';
  findBtn.className = 'sl-bar-btn sl-bar-text sl-find-work';
  findBtn.title = 'Find my work — fly to the nearest shapes (Home). Shift-click for the next cluster.';
  findBtn.setAttribute('aria-label', 'Find my work');
  findBtn.append(svgIcon(CHROME_ICONS.findWork), document.createTextNode('Find my work'));
  findBtn.addEventListener('click', (e) => {
    if (!editor.findNearestWork({ skipVisible: e.shiftKey })) editor.toast('Nothing on this page yet');
  });
  centre.append(undoBtn, redoBtn, sep(), backBtn, fwdBtn, findBtn);

  const crumbs = document.createElement('nav');
  crumbs.className = 'sl-crumbs';
  crumbs.setAttribute('aria-label', 'Frame path');
  crumbs.hidden = true;
  const crumbList = document.createElement('ol');
  crumbs.appendChild(crumbList);
  centre.appendChild(crumbs);

  // -- right: tidy, zoom, theme -------------------------------------------
  const right = mkGroup('sl-bar-right', 'View');

  const tidyBtn = document.createElement('button');
  tidyBtn.type = 'button';
  tidyBtn.className = 'sl-bar-btn sl-bar-text sl-tidy';
  tidyBtn.title = 'Tidy up the selection';
  tidyBtn.append(document.createTextNode('Tidy'), svgIcon(CHROME_ICONS.chevronDown, 'sl-icon sl-bar-caret'));
  const tidyMenu = createMenu({ label: 'Tidy', entries: tidyEntries(editor, true), ...menuHost, onClose: collapse(tidyBtn) });
  wireTrigger(tidyBtn, tidyMenu);

  const zoomBtn = document.createElement('button');
  zoomBtn.type = 'button';
  zoomBtn.className = 'sl-bar-btn sl-bar-text sl-zoom';
  zoomBtn.title = 'Zoom';
  const zoomText = document.createElement('span');
  zoomBtn.append(zoomText, svgIcon(CHROME_ICONS.chevronDown, 'sl-icon sl-bar-caret'));
  const zoomBy = (dir: 1 | -1): void => {
    editor.zoomTo(stepZoom(scaleOf(editor.camera), dir), { x: editor.vw / 2, y: editor.vh / 2 });
  };
  const zoomMenu = createMenu({
    label: 'Zoom',
    ...menuHost,
    onClose: collapse(zoomBtn),
    entries: [
      { kind: 'item', id: 'zoom-in', label: 'Zoom in', shortcut: 'Ctrl +', run: () => zoomBy(1) },
      { kind: 'item', id: 'zoom-out', label: 'Zoom out', shortcut: 'Ctrl −', run: () => zoomBy(-1) },
      { kind: 'item', id: 'zoom-100', label: 'Zoom to 100%', run: () => editor.resetZoom() },
      { kind: 'separator' },
      { kind: 'item', id: 'zoom-fit', label: 'Zoom to fit', shortcut: 'Shift+1', run: () => editor.zoomToFit() },
      {
        kind: 'item',
        id: 'zoom-selection',
        label: 'Zoom to selection',
        shortcut: 'Shift+2',
        run: () => editor.zoomToSelection(),
        state: () => (editor.selection.isEmpty ? { disabled: true, reason: 'Select something to zoom to' } : {}),
      },
      { kind: 'separator' },
      { kind: 'item', id: 'find-work', label: 'Find my work', shortcut: 'Home', run: () => void editor.findNearestWork() },
      {
        kind: 'item',
        id: 'next-cluster',
        label: 'Next cluster',
        shortcut: 'Shift+Home',
        run: () => void editor.findNearestWork({ skipVisible: true }),
      },
    ],
  });
  wireTrigger(zoomBtn, zoomMenu);

  const themeBtn = iconButton('Switch to dark theme', CHROME_ICONS.moon, () => {
    editor.theme.setMode(editor.theme.effective === 'dark' ? 'light' : 'dark');
    schedule();
  });
  let themeShown: 'light' | 'dark' | null = null;

  right.append(tidyBtn, zoomBtn, themeBtn);
  parent.appendChild(bar);

  // -- state sync ---------------------------------------------------------
  let crumbSig = '';

  function renderCrumbs(): void {
    const nav = editor.nav;
    const sig = nav.map((n) => `${n.frame ?? ''}:${n.name}`).join('|');
    if (sig === crumbSig) return;
    crumbSig = sig;
    crumbList.replaceChildren();
    crumbs.hidden = nav.length <= 1;
    nav.forEach((level, i) => {
      const li = document.createElement('li');
      const last = i === nav.length - 1;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sl-crumb';
      b.textContent = i === 0 ? 'Board' : level.name || 'Frame';
      if (last) b.setAttribute('aria-current', 'location');
      else b.title = `Go up to ${i === 0 ? 'the board' : level.name || 'this frame'}`;
      b.addEventListener('click', () => {
        if (!last) editor.goToLevel(i);
        editor.host.focus();
      });
      li.appendChild(b);
      crumbList.appendChild(li);
    });
  }

  function update(): void {
    if (!editingTitle) {
      const t = currentTitle();
      if (titleText.textContent !== t) titleText.textContent = t;
      const lbl = `Board name: ${t}. Rename`;
      if (titleBtn.getAttribute('aria-label') !== lbl) titleBtn.setAttribute('aria-label', lbl);
    }

    const h = editor.history;
    const cu = h.canUndo();
    const cr = h.canRedo();
    const ul = h.undoLabel();
    const rl = h.redoLabel();
    setDisabled(undoBtn, !cu, undoTitle(ul, cu), cu ? `Undo ${ul ?? ''}`.trim() : 'Undo');
    setDisabled(redoBtn, !cr, redoTitle(rl, cr), cr ? `Redo ${rl ?? ''}`.trim() : 'Redo');

    const cb = editor.canGoBack();
    const cf = editor.canGoForward();
    const bl = editor.cameraHistory.backLabel();
    const fl = editor.cameraHistory.forwardLabel();
    setDisabled(backBtn, !cb, cb ? `Back${bl ? ` to ${bl}` : ''} (Alt+Left)` : 'Nothing to go back to');
    setDisabled(fwdBtn, !cf, cf ? `Forward${fl ? ` to ${fl}` : ''} (Alt+Right)` : 'Nothing to go forward to');

    const z = formatZoom(scaleOf(editor.camera));
    if (zoomText.textContent !== z) {
      zoomText.textContent = z;
      zoomBtn.setAttribute('aria-label', `Zoom ${z}`);
      zoomBtn.title = `Zoom ${z} — open zoom menu`;
    }

    const theme = editor.theme.effective;
    if (theme !== themeShown) {
      themeShown = theme;
      const next = theme === 'dark' ? 'light' : 'dark';
      themeBtn.replaceChildren(svgIcon(theme === 'dark' ? CHROME_ICONS.sun : CHROME_ICONS.moon));
      themeBtn.title = `Switch to ${next} theme (K)`;
      themeBtn.setAttribute('aria-label', `Switch to ${next} theme`);
    }

    renderCrumbs();
  }

  let raf = 0;
  function schedule(): void {
    if (raf) return;
    if (typeof requestAnimationFrame !== 'function') {
      update();
      return;
    }
    raf = requestAnimationFrame(() => {
      raf = 0;
      update();
    });
  }

  const unsubs = [
    editor.store.subscribe(schedule),
    editor.history.subscribe(schedule),
    editor.cameraHistory.subscribe(schedule),
    editor.theme.subscribe(schedule),
  ];

  update();

  return {
    el: bar,
    zoomMenu,
    tidyMenu,
    boardMenu,
    update,
    destroy() {
      for (const u of unsubs) u();
      if (raf) cancelAnimationFrame(raf);
      zoomMenu.destroy();
      tidyMenu.destroy();
      boardMenu.destroy();
      bar.remove();
    },
  };
}
