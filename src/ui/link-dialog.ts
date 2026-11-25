/**
 * Creating links: the other half of "links that teleport you to your work".
 *
 * Following a link already works (click a linked shape and the camera flies
 * to its target, with Back to return). This is how a link gets made:
 *
 *   1. Select the shape(s) that should jump somewhere and press Ctrl+L, or
 *      right-click → Link…
 *   2. Either type a web address, or press "Pick on the board" and click the
 *      shape or frame to jump to. You can pan, zoom and switch pages while
 *      picking, so the target can be anywhere.
 *
 * It replaces window.prompt, which the desktop webview does not reliably
 * provide and which could only ever take a URL.
 */

import { screenToWorld } from '@/core/camera';
import type { PageId, Shape, ShapeId, ShapeLink, Vec } from '@/core/types';
import type { Editor } from '@/editor';
import { parseLinkHref } from './context-menu';
import './link-dialog.css';

export interface LinkDialogHandle {
  /** Open for these shapes. Ignored when `ids` is empty. */
  open(ids: readonly ShapeId[]): void;
  /** True while waiting for the user to click a target on the board. */
  readonly picking: boolean;
  cancel(): void;
  destroy(): void;
}

function shapeName(s: Shape | undefined): string {
  if (!s) return 'a shape';
  const anyS = s as Shape & { name?: string; props?: { text?: string } };
  const text = (anyS.name ?? anyS.props?.text ?? '').trim().replace(/\s+/g, ' ');
  if (text) return `“${text.length > 40 ? `${text.slice(0, 39)}…` : text}”`;
  return s.type === 'frame' ? 'a frame' : s.type === 'note' ? 'a sticky note' : `a ${s.type} shape`;
}

/** Human description of an existing link, for the dialog's "currently" line. */
export function describeLink(editor: Editor, link: ShapeLink): string {
  switch (link.kind) {
    case 'url':
      return link.href;
    case 'page': {
      const p = editor.store.doc.pages.find((pg) => pg.id === link.target);
      return p ? `page “${p.name}”` : 'a deleted page';
    }
    case 'frame':
    case 'shape': {
      const page = 'page' in link && link.page ? editor.store.doc.pages.find((pg) => pg.id === link.page) : undefined;
      const s = (page ?? editor.store.page).shapes[link.target];
      return s ? `${shapeName(s)}${page && page.id !== editor.store.page.id ? ` on “${page.name}”` : ''}` : 'a deleted shape';
    }
  }
}

export function mountLinkDialog(editor: Editor, parent: HTMLElement = document.body): LinkDialogHandle {
  const doc = parent.ownerDocument;

  // -- dialog --------------------------------------------------------------
  const dlg = doc.createElement('div');
  dlg.className = 'sl-link-dialog';
  dlg.setAttribute('role', 'dialog');
  dlg.setAttribute('aria-label', 'Link');
  dlg.hidden = true;
  dlg.innerHTML = `
    <div class="sl-link-head"><span class="sl-link-title">Link</span><button type="button" class="sl-link-x" aria-label="Close">×</button></div>
    <p class="sl-link-current" hidden></p>
    <button type="button" class="sl-link-pick">Pick something on the board…</button>
    <div class="sl-link-or">or a web address</div>
    <form class="sl-link-form">
      <input class="sl-link-url" type="text" inputmode="url" spellcheck="false" autocomplete="off" placeholder="https://…" aria-label="Web address">
      <button type="submit" class="sl-link-go">Link</button>
    </form>
    <button type="button" class="sl-link-remove" hidden>Remove link</button>`;
  parent.appendChild(dlg);

  const $ = <T extends HTMLElement>(sel: string): T => dlg.querySelector(sel) as T;
  const current = $<HTMLParagraphElement>('.sl-link-current');
  const urlInput = $<HTMLInputElement>('.sl-link-url');
  const removeBtn = $<HTMLButtonElement>('.sl-link-remove');

  // -- pick banner ------------------------------------------------------------
  const banner = doc.createElement('div');
  banner.className = 'sl-link-banner';
  banner.setAttribute('role', 'status');
  banner.hidden = true;
  banner.innerHTML = `<span>Click the shape or frame this should jump to. Pan, zoom or switch pages to find it.</span><button type="button">Cancel</button>`;
  parent.appendChild(banner);

  let ids: ShapeId[] = [];
  let sourcePage: PageId | null = null;
  let picking = false;
  let returnFocus: HTMLElement | null = null;

  function apply(link: ShapeLink | null): void {
    // Links live on shapes of the source page; come back to it first.
    if (sourcePage && editor.store.page.id !== sourcePage) editor.store.setPage(sourcePage);
    for (const id of ids) editor.setLink(id, link);
    editor.selection.set(ids);
  }

  function closeDialog(): void {
    dlg.hidden = true;
    doc.removeEventListener('pointerdown', onOutside, true);
    (returnFocus ?? editor.host).focus();
  }

  function onOutside(e: PointerEvent): void {
    if (!dlg.contains(e.target as Node)) closeDialog();
  }

  function open(next: readonly ShapeId[]): void {
    if (next.length === 0) return;
    stopPicking();
    ids = [...next];
    sourcePage = editor.store.page.id;
    returnFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
    const first = editor.store.get(ids[0] as ShapeId);
    const link = first?.link;
    current.hidden = !link;
    current.textContent = link ? `Currently jumps to ${describeLink(editor, link)}` : '';
    removeBtn.hidden = !link;
    urlInput.value = link?.kind === 'url' ? link.href : '';
    $<HTMLSpanElement>('.sl-link-title').textContent = ids.length > 1 ? `Link ${ids.length} shapes` : 'Link';
    dlg.hidden = false;
    $<HTMLButtonElement>('.sl-link-pick').focus();
    // Next tick, so the click that opened us does not close us.
    setTimeout(() => doc.addEventListener('pointerdown', onOutside, true), 0);
  }

  // -- picking -----------------------------------------------------------------
  function onPickPointer(e: PointerEvent): void {
    if (!picking || e.button !== 0) return;
    // Space-drag swaps in the hand tool; let it pan rather than pick.
    if (editor.tools.currentId !== 'select') return;
    const r = editor.host.getBoundingClientRect();
    const world = screenToWorld(editor.camera, editor.vw, editor.vh, { x: e.clientX - r.left, y: e.clientY - r.top });
    // Ordinary hit-testing treats a frame's empty interior as canvas (so you
    // can drag-select inside one). When picking a link target, clicking
    // anywhere in a frame should pick it: fall back to the innermost frame
    // under the pointer.
    const hit = editor.hitTest(world, { tolerancePx: 6, ignore: ids }) ?? innermostFrameAt(world);
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!hit) {
      editor.toast('Click a shape or frame to link to');
      return;
    }
    const page = editor.store.page.id;
    const link: ShapeLink = page === sourcePage ? { kind: 'shape', target: hit.id } : { kind: 'shape', target: hit.id, page };
    stopPicking();
    apply(link);
    editor.toast(`Linked — click it to jump to ${shapeName(hit)}`);
  }

  function innermostFrameAt(p: Vec): Shape | null {
    let best: Shape | null = null;
    let bestArea = Infinity;
    for (const s of Object.values(editor.store.page.shapes)) {
      if (s.type !== 'frame' || s.hidden || ids.includes(s.id)) continue;
      // Frames are axis-aligned in practice; use their box.
      if (p.x < s.x || p.y < s.y || p.x > s.x + s.w || p.y > s.y + s.h) continue;
      const area = s.w * s.h;
      if (area < bestArea) {
        best = s;
        bestArea = area;
      }
    }
    return best;
  }

  function onPickKey(e: KeyboardEvent): void {
    if (picking && e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cancel();
    }
  }

  function startPicking(): void {
    closeDialog();
    picking = true;
    banner.hidden = false;
    editor.selection.clear();
    editor.tools.setTool('select');
    editor.host.classList.add('is-link-picking');
    editor.host.addEventListener('pointerdown', onPickPointer, true);
    window.addEventListener('keydown', onPickKey, true);
    editor.host.focus();
  }

  function stopPicking(): void {
    if (!picking) return;
    picking = false;
    banner.hidden = true;
    editor.host.classList.remove('is-link-picking');
    editor.host.removeEventListener('pointerdown', onPickPointer, true);
    window.removeEventListener('keydown', onPickKey, true);
  }

  function cancel(): void {
    const wasPicking = picking;
    stopPicking();
    if (!dlg.hidden) closeDialog();
    if (wasPicking) {
      if (sourcePage && editor.store.page.id !== sourcePage) editor.store.setPage(sourcePage);
      editor.selection.set(ids);
    }
  }

  // -- wiring --------------------------------------------------------------------
  $<HTMLButtonElement>('.sl-link-x').addEventListener('click', closeDialog);
  $<HTMLButtonElement>('.sl-link-pick').addEventListener('click', startPicking);
  banner.querySelector('button')?.addEventListener('click', cancel);
  removeBtn.addEventListener('click', () => {
    apply(null);
    closeDialog();
    editor.toast(ids.length > 1 ? 'Links removed' : 'Link removed');
  });
  $<HTMLFormElement>('.sl-link-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = urlInput.value.trim();
    if (raw === '') {
      urlInput.focus();
      return;
    }
    const href = parseLinkHref(raw);
    if (!href) {
      editor.toast('That is not a web or email address');
      urlInput.focus();
      return;
    }
    apply({ kind: 'url', href });
    closeDialog();
  });
  dlg.addEventListener('keydown', (e) => {
    // Typing in the dialog must never reach canvas shortcuts.
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      closeDialog();
    }
  });

  return {
    open,
    get picking() {
      return picking;
    },
    cancel,
    destroy() {
      stopPicking();
      doc.removeEventListener('pointerdown', onOutside, true);
      dlg.remove();
      banner.remove();
    },
  };
}
