/**
 * Sticky-note tool plus the pure auto-shrink fit used by render/shapes/note.ts.
 */

import type { Color, NoteShape, Pointer, ShapeId, TextProps } from '@/core/types';
import { createShapeId } from '@/core/ids';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';
import {
  commitText,
  createCanvasMeasurer,
  openTextEditor,
  type TextMeasurer,
} from '@/ui/text-editor';

export const NOTE_SIZE = 200;
export const NOTE_PADDING = 12;
export const NOTE_MAX_FONT = 28;
export const NOTE_MIN_FONT = 10;

/** 12-colour palette from the theme's accent tokens. */
export const NOTE_COLORS: readonly Color[] = Array.from({ length: 12 }, (_, i) => `t:accent${i + 1}` as Color);

let nextColor = 0;
/** Cycle through the palette; pass an index to pick one explicitly. */
export function pickNoteColor(index?: number): Color {
  const i = index ?? nextColor++;
  return NOTE_COLORS[((i % 12) + 12) % 12]!;
}

export interface NoteFit {
  /** Chosen font size in world units. */
  fontSize: number;
  /** False when even the floor size overflows: the renderer should clip. */
  fits: boolean;
  /** Wrapped lines at the chosen size. */
  lines: string[];
  /** Height of the wrapped text at the chosen size. */
  height: number;
}

export interface FitOpts {
  maxSize?: number;
  minSize?: number;
  padding?: number;
  /** Search tolerance in world units. */
  precision?: number;
}

/**
 * Largest font size in [minSize, maxSize] at which `text` wrapped to the note's
 * inner width fits the inner height. Binary search: fit is monotonic in size
 * (bigger text never needs less room), and so a bigger box never yields a
 * smaller size. Pure: all measuring goes through the injected `measure`.
 */
export function fitNoteFontSize(
  text: string,
  box: { w: number; h: number },
  props: Pick<TextProps, 'font' | 'bold' | 'italic'>,
  measure: TextMeasurer,
  opts: FitOpts = {},
): NoteFit {
  const maxSize = opts.maxSize ?? NOTE_MAX_FONT;
  const minSize = Math.min(opts.minSize ?? NOTE_MIN_FONT, maxSize);
  const pad = opts.padding ?? NOTE_PADDING;
  const precision = opts.precision ?? 0.25;
  const innerW = Math.max(1, box.w - pad * 2);
  const innerH = Math.max(1, box.h - pad * 2);

  const at = (size: number) => {
    const m = measure(text, { ...props, fontSize: size }, innerW);
    return { m, ok: m.h <= innerH && m.w <= innerW + 1e-6 };
  };

  const top = at(maxSize);
  if (top.ok) return { fontSize: maxSize, fits: true, lines: top.m.lines, height: top.m.h };
  const floor = at(minSize);
  if (!floor.ok) return { fontSize: minSize, fits: false, lines: floor.m.lines, height: floor.m.h };

  let lo = minSize; // known to fit
  let hi = maxSize; // known not to fit
  let best = floor.m;
  while (hi - lo > precision) {
    const mid = (lo + hi) / 2;
    const r = at(mid);
    if (r.ok) {
      lo = mid;
      best = r.m;
    } else hi = mid;
  }
  return { fontSize: lo, fits: true, lines: best.lines, height: best.h };
}

const NOTE_TEXT: Omit<TextProps, 'text'> = {
  font: 'hand',
  fontSize: NOTE_MAX_FONT,
  bold: false,
  italic: false,
  align: 'center',
  valign: 'middle',
  color: 't:ink',
};

export function createNoteTool(): Tool {
  const measure = createCanvasMeasurer();
  let down: Pointer | null = null;

  function openFor(editor: Editor, id: ShapeId, isNew: boolean, shape: NoteShape): void {
    const text = shape.props.text;
    const fit = fitNoteFontSize(text, shape, shape.props, measure);
    openTextEditor({
      editor,
      shapeId: id,
      initialText: text,
      props: { ...shape.props, fontSize: fit.fontSize },
      worldBox: {
        x: shape.x + NOTE_PADDING,
        y: shape.y + NOTE_PADDING,
        w: shape.w - NOTE_PADDING * 2,
        h: shape.h - NOTE_PADDING * 2,
        rotation: shape.rotation,
      },
      selectAll: !isNew,
      onCancel: () => undefined,
      onCommit: (t) => {
        commitText(editor.store, {
          shapeId: id,
          isNew,
          text: t,
          measure,
          create: (t) => ({ ...shape, props: { ...shape.props, text: t } }),
        });
      },
    });
  }

  return {
    id: 'note',
    cursor: 'crosshair',
    oneShot: true,

    onPointerDown(_editor, p) {
      down = p;
    },
    onPointerUp(editor, p) {
      const start = down;
      down = null;
      if (!start) return;
      const hit = editor.hitTest(p.world);
      if (hit?.type === 'note') {
        openFor(editor, hit.id, false, hit);
        return;
      }
      const id = createShapeId();
      const shape = {
        type: 'note',
        id,
        parent: editor.currentFrame,
        x: p.world.x - NOTE_SIZE / 2,
        y: p.world.y - NOTE_SIZE / 2,
        w: NOTE_SIZE,
        h: NOTE_SIZE,
        rotation: 0,
        opacity: 1,
        locked: false,
        hidden: false,
        fill: pickNoteColor(),
        props: { ...NOTE_TEXT, text: '' },
      } as NoteShape;
      openFor(editor, id, true, shape);
    },
    onCancel() {
      down = null;
    },
  };
}
