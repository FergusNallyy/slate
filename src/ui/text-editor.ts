/**
 * DOM overlay text editor.
 *
 * Canvas can't edit text (no caret, IME, selection or a11y), so we render text
 * to canvas as usual and, while editing, float a real contenteditable exactly
 * over it. The overlay is laid out at the shape's WORLD font size and then
 * positioned with a CSS transform (translate to the shape's screen position,
 * scale by the camera). Because the browser scales the already-laid-out text,
 * the overlay stays glyph-aligned with the canvas at any zoom and we never
 * recompute font px per frame.
 */

import type { Camera, FontFamily, Rect, Shape, ShapeId, TextProps } from '@/core/types';
import type { Editor } from '@/editor';
import type { Store } from '@/core/store';
import { scaleOf, worldToScreen } from '@/core/camera';
import type { TextRun } from '@/render/backends/types';

// ---------------------------------------------------------------------------
// Shared typography (mirrors render/backends/canvas2d.ts so both agree)
// ---------------------------------------------------------------------------

export const FONT_STACKS: Record<FontFamily, string> = {
  sans: '"Inter", system-ui, -apple-system, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  mono: '"JetBrains Mono", ui-monospace, "Cascadia Code", monospace',
  hand: '"Caveat", "Segoe Print", cursive',
};

/** Line height multiplier used by every text-bearing shape and the overlay. */
export const LINE_HEIGHT = 1.25;

type FontProps = Pick<TextProps, 'font' | 'fontSize' | 'bold' | 'italic'>;

export function cssFontShorthand(p: FontProps): string {
  return `${p.italic ? 'italic ' : ''}${p.bold ? 'bold ' : ''}${p.fontSize}px/${LINE_HEIGHT} ${FONT_STACKS[p.font]}`;
}

// ---------------------------------------------------------------------------
// Measuring and wrapping (pure given an injected width function)
// ---------------------------------------------------------------------------

/** Width in world units of a single line of text. */
export type WidthFn = (line: string) => number;

function breakWord(word: string, maxWidth: number, width: WidthFn): string[] {
  const parts: string[] = [];
  let cur = '';
  for (const ch of word) {
    if (cur !== '' && width(cur + ch) > maxWidth) {
      parts.push(cur);
      cur = ch;
    } else cur += ch;
  }
  parts.push(cur);
  return parts;
}

/**
 * Greedy word wrap. Honours explicit newlines and hard-breaks a single
 * over-long word by character so no line exceeds `maxWidth` (bar one glyph
 * wider than the box). `maxWidth` null = never wrap.
 */
export function wrapText(text: string, maxWidth: number | null, width: WidthFn): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    if (maxWidth === null || para === '' || width(para) <= maxWidth) {
      out.push(para);
      continue;
    }
    let line = '';
    const place = (word: string): void => {
      line = word;
      if (width(line.trimEnd()) > maxWidth) {
        const parts = breakWord(line.trimEnd(), maxWidth, width);
        for (let i = 0; i < parts.length - 1; i++) out.push(parts[i]!);
        line = parts[parts.length - 1]!;
      }
    };
    for (const word of para.split(/(?<= )/)) {
      if (line === '') place(word);
      else if (width((line + word).trimEnd()) <= maxWidth) line += word;
      else {
        out.push(line.trimEnd());
        place(word);
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

export interface Measured {
  w: number;
  h: number;
  lines: string[];
}

/** Measure `text` at `props.fontSize`, wrapped to `maxWidth` (null = no wrap). */
export type TextMeasurer = (text: string, props: FontProps, maxWidth: number | null) => Measured;

/** Build a measurer from a per-line width function factory (injectable in tests). */
export function makeMeasurer(widthFor: (props: FontProps) => WidthFn): TextMeasurer {
  return (text, props, maxWidth) => {
    const width = widthFor(props);
    const lines = wrapText(text, maxWidth, width);
    let w = 0;
    for (const l of lines) w = Math.max(w, width(l));
    return { w, h: lines.length * props.fontSize * LINE_HEIGHT, lines };
  };
}

let scratch: CanvasRenderingContext2D | null | undefined;

/** Canvas-backed measurer; falls back to a 0.55em/char estimate where no canvas exists. */
export function createCanvasMeasurer(): TextMeasurer {
  return makeMeasurer((props) => {
    if (scratch === undefined) {
      try {
        scratch = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
      } catch {
        scratch = null;
      }
    }
    const ctx = scratch;
    if (!ctx) return (line) => line.length * props.fontSize * 0.55;
    ctx.font = `${props.italic ? 'italic ' : ''}${props.bold ? 'bold ' : ''}${props.fontSize}px ${FONT_STACKS[props.font]}`;
    return (line) => ctx.measureText(line).width;
  });
}

/** Adapt Painter.measureText into a TextMeasurer (for the shape renderers). */
export function measurerFromPainter(
  measure: (run: TextRun) => { w: number; h: number; lines: string[] },
): TextMeasurer {
  return (text, props, maxWidth) =>
    measure({
      text,
      font: props.font,
      size: props.fontSize,
      bold: props.bold,
      italic: props.italic,
      align: 'left',
      maxWidth,
      lineHeight: LINE_HEIGHT,
    });
}

// ---------------------------------------------------------------------------
// Overlay transform maths (pure)
// ---------------------------------------------------------------------------

export interface OverlayTransform {
  /** Screen CSS px of the box's top-left. */
  x: number;
  y: number;
  /** Camera scale: screen px per world unit. */
  scale: number;
  rotation: number;
  css: string;
}

/**
 * CSS transform that puts an element laid out in WORLD units at the world box
 * `box`. Requires transform-origin `0 0`. Rotation is about the box centre.
 */
export function overlayTransform(camera: Camera, vw: number, vh: number, box: Rect, rotation = 0): OverlayTransform {
  const s = scaleOf(camera);
  const p = worldToScreen(camera, vw, vh, { x: box.x, y: box.y });
  let css = `translate(${p.x}px, ${p.y}px) scale(${s})`;
  if (rotation !== 0) {
    css += ` translate(${box.w / 2}px, ${box.h / 2}px) rotate(${rotation}rad) translate(${-box.w / 2}px, ${-box.h / 2}px)`;
  }
  return { x: p.x, y: p.y, scale: s, rotation, css };
}

/** Vertical offset (world units) of text of height `textH` inside a box of height `boxH`. */
export function valignOffset(valign: TextProps['valign'], boxH: number, textH: number): number {
  if (valign === 'top') return 0;
  const free = Math.max(0, boxH - textH);
  return valign === 'middle' ? free / 2 : free;
}

// ---------------------------------------------------------------------------
// Commit rule (store write)
// ---------------------------------------------------------------------------

export type CommitTarget = 'text' | 'note' | 'label';
export type CommitResult = 'created' | 'updated' | 'deleted' | 'discarded' | 'unchanged';

export interface CommitRequest {
  shapeId: ShapeId;
  /** True when this editing session began by creating the shape. */
  isNew: boolean;
  text: string;
  measure: TextMeasurer;
  /**
   * Builds the shape for a brand-new, non-empty commit. Shapes are created
   * lazily so cancelling or emptying never leaves anything in the document or
   * the undo stack.
   */
  create?: (text: string) => Partial<Shape> & Pick<Shape, 'type'>;
}

export const isBlank = (s: string): boolean => s.trim() === '';

/**
 * Writes an edit in ONE transaction. Rules:
 *  - not in the store yet: blank -> nothing created; else created.
 *  - in the store, blank, and (isNew or a text shape): removed, so no
 *    invisible empty text shape is ever left on the board.
 *  - otherwise text is updated (text shapes also refit w/h).
 */
export function commitText(store: Store, req: CommitRequest): CommitResult {
  const { shapeId, text } = req;
  const existing = store.get(shapeId);
  if (!existing) {
    if (isBlank(text) || !req.create) return 'discarded';
    store.transact('Add text', (tx) => {
      tx.add({ ...req.create!(text), id: shapeId });
    });
    return 'created';
  }
  if (isBlank(text) && (req.isNew || existing.type === 'text')) {
    store.transact('Delete empty text', (tx) => tx.remove(shapeId));
    return 'deleted';
  }
  let result: CommitResult = 'unchanged';
  store.transact('Edit text', (tx) => {
    if (existing.type === 'text') {
      if (existing.props.text === text) return;
      const props = { ...existing.props, text };
      const m = req.measure(text, props, existing.autoWidth ? null : existing.w);
      tx.update(shapeId, { props, w: existing.autoWidth ? Math.max(m.w, 1) : existing.w, h: m.h } as Partial<Shape>);
      result = 'updated';
    } else if (existing.type === 'note') {
      if (existing.props.text === text) return;
      tx.update(shapeId, { props: { ...existing.props, text } } as Partial<Shape>);
      result = 'updated';
    } else if (existing.type === 'geo') {
      if (existing.label.text === text) return;
      tx.update(shapeId, { label: { ...existing.label, text } } as Partial<Shape>);
      result = 'updated';
    }
  });
  return result;
}

// ---------------------------------------------------------------------------
// The overlay
// ---------------------------------------------------------------------------

export type CommitReason = 'click-outside' | 'tab' | 'mod-enter' | 'dispose';

export interface OpenTextEditorOpts {
  editor: Editor;
  shapeId: ShapeId;
  initialText: string;
  props: TextProps;
  /** World box of the text area. `rotation` is radians about its centre. */
  worldBox: Rect & { rotation?: number };
  /** True: never wrap, width follows the text. False: wrap at worldBox.w. */
  autoWidth?: boolean;
  /** Select all text on open (editing an existing shape) instead of caret-at-end. */
  selectAll?: boolean;
  /** Mount point; defaults to the `.canvas-host` element. */
  host?: HTMLElement;
  onCommit: (text: string, reason: CommitReason) => void;
  onCancel: () => void;
}

export interface TextEditorHandle {
  readonly el: HTMLElement;
  getText(): string;
  /** Re-run alignment (also automatic on camera/store changes and input). */
  reposition(): void;
  dispose(): void;
}

let active: TextEditorHandle | null = null;
const committers = new WeakMap<TextEditorHandle, () => void>();

/** Commit and close whichever editor is open, if any. */
export function closeActiveTextEditor(): void {
  if (active) committers.get(active)?.();
}

export function readText(el: HTMLElement): string {
  const raw = (el as HTMLElement & { innerText?: string }).innerText ?? el.textContent ?? '';
  // Browsers append a trailing newline for a final empty line.
  return raw.replace(/\r\n?/g, '\n').replace(/\n$/, '');
}

export function openTextEditor(o: OpenTextEditorOpts): TextEditorHandle {
  closeActiveTextEditor();

  const { editor, props, worldBox } = o;
  const autoWidth = o.autoWidth ?? false;
  const host = o.host ?? (document.querySelector('.canvas-host') as HTMLElement | null) ?? document.body;
  const el = document.createElement('div');
  el.className = 'text-editor';
  el.setAttribute('role', 'textbox');
  el.setAttribute('aria-multiline', 'true');
  el.setAttribute('aria-label', 'Edit text');
  el.spellcheck = false;
  // plaintext-only where supported keeps rich content out; paste is also handled.
  try {
    el.contentEditable = 'plaintext-only';
  } catch {
    /* unsupported value */
  }
  if (el.contentEditable !== 'plaintext-only') el.contentEditable = 'true';
  el.textContent = o.initialText;

  const s = el.style;
  s.left = '0';
  s.top = '0';
  s.transformOrigin = '0 0';
  s.font = cssFontShorthand(props);
  s.color = editor.theme.resolve(props.color);
  s.textAlign = props.align;
  s.caretColor = s.color;
  if (autoWidth) {
    s.whiteSpace = 'pre';
    s.width = 'max-content';
    s.minWidth = '1ch';
  } else {
    s.whiteSpace = 'pre-wrap';
    s.width = `${worldBox.w}px`;
  }
  host.appendChild(el);

  const reposition = (): void => {
    const textH = el.offsetHeight;
    const dy = autoWidth ? 0 : valignOffset(props.valign, worldBox.h, textH);
    el.style.transform = overlayTransform(
      editor.camera,
      editor.vw,
      editor.vh,
      { x: worldBox.x, y: worldBox.y + dy, w: worldBox.w, h: textH },
      worldBox.rotation ?? 0,
    ).css;
  };
  reposition();

  let done = false;
  const commit = (reason: CommitReason): void => {
    if (done) return;
    const text = readText(el);
    handle.dispose();
    o.onCommit(text, reason);
  };
  const cancel = (): void => {
    if (done) return;
    handle.dispose();
    o.onCancel();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    e.stopPropagation(); // keep tool/shortcut handlers out while typing
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      commit('mod-enter');
    } else if (e.key === 'Tab') {
      e.preventDefault(); // never insert a tab character
      commit('tab');
    }
  };
  const onKeyUp = (e: KeyboardEvent): void => e.stopPropagation();
  const onPaste = (e: ClipboardEvent): void => {
    e.preventDefault();
    const text = (e.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
    if (!text) return;
    if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, text)) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const r = sel.getRangeAt(0);
    r.deleteContents();
    const node = document.createTextNode(text);
    r.insertNode(node);
    r.setStartAfter(node);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    reposition();
  };
  const onDrop = (e: DragEvent): void => e.preventDefault();
  const onInput = (): void => reposition();
  const stop = (e: Event): void => e.stopPropagation();
  const onOutside = (e: Event): void => {
    if (e.target instanceof Node && el.contains(e.target)) return;
    commit('click-outside');
  };

  el.addEventListener('keydown', onKeyDown);
  el.addEventListener('keyup', onKeyUp);
  el.addEventListener('paste', onPaste);
  el.addEventListener('drop', onDrop);
  el.addEventListener('input', onInput);
  // Pointer events inside the editor must not reach canvas tools.
  el.addEventListener('pointerdown', stop);
  el.addEventListener('dblclick', stop);

  // Registered next tick so the gesture that opened us can't close us.
  const outsideTimer = setTimeout(() => document.addEventListener('pointerdown', onOutside, true), 0);
  const unsub = editor.store.subscribe(reposition);
  window.addEventListener('resize', reposition);

  const handle: TextEditorHandle = {
    el,
    getText: () => readText(el),
    reposition,
    dispose() {
      done = true;
      clearTimeout(outsideTimer);
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('resize', reposition);
      unsub();
      el.removeEventListener('keydown', onKeyDown);
      el.removeEventListener('keyup', onKeyUp);
      el.removeEventListener('paste', onPaste);
      el.removeEventListener('drop', onDrop);
      el.removeEventListener('input', onInput);
      el.removeEventListener('pointerdown', stop);
      el.removeEventListener('dblclick', stop);
      el.remove();
      if (active === handle) active = null;
      committers.delete(handle);
    },
  };
  committers.set(handle, () => commit('dispose'));
  active = handle;

  el.focus({ preventScroll: true });
  const sel = window.getSelection();
  if (sel) {
    const r = document.createRange();
    r.selectNodeContents(el);
    if (!o.selectAll) r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
  }
  return handle;
}
