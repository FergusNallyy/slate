/**
 * Measure tool: drag to read off a distance (world units) and an angle.
 *
 * Ephemeral. The measurement is drawn on the overlay only while the pointer is
 * down and is gone on release, so nothing is previewed in the store or on the
 * static layer. Shift snaps the angle to 15-degree steps.
 *
 * Angle convention: degrees in [0, 360), measured from the +x axis. Y points
 * down, so 90 is straight down the screen.
 */

import type { Vec } from '@/core/types';
import { snapAngle } from '@/core/geometry';
import type { Editor } from '@/editor';
import type { Painter, TextRun } from '@/render/backends/types';
import { SELECTION_COLOR } from '@/render/overlay';
import type { Tool } from '@/tools/ToolManager';

export const MEASURE_SNAP_DEG = 15;
const MEASURE_SNAP_RAD = (MEASURE_SNAP_DEG * Math.PI) / 180;

export interface Measurement {
  /** World units. */
  distance: number;
  /** Degrees in [0, 360). */
  angleDeg: number;
}

export function measureLine(a: Vec, b: Vec): Measurement {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  deg = ((deg % 360) + 360) % 360;
  return { distance: Math.hypot(dx, dy), angleDeg: deg };
}

/**
 * The drag end, with its angle snapped to the nearest MEASURE_SNAP_DEG when
 * `shift` is held. The length is unchanged. Without shift it returns `end`.
 */
export function snapMeasureEnd(start: Vec, end: Vec, shift: boolean): Vec {
  if (!shift) return end;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return end;
  // Tolerance of a full step means the snap always applies to the nearest step.
  const theta = snapAngle(Math.atan2(dy, dx), MEASURE_SNAP_RAD, MEASURE_SNAP_RAD);
  return { x: start.x + len * Math.cos(theta), y: start.y + len * Math.sin(theta) };
}

/** Distance to one decimal place below 100 units, whole units above. */
export function formatDistance(distance: number): string {
  if (distance >= 100) return String(Math.round(distance));
  return String(Math.round(distance * 10) / 10);
}

/** Angle to one decimal place with a degree sign. 360 rounds back to 0. */
export function formatAngle(deg: number): string {
  const rounded = (Math.round(deg * 10) / 10) % 360;
  return `${rounded}°`;
}

export function formatMeasurement(m: Measurement): string {
  return `${formatDistance(m.distance)} units · ${formatAngle(m.angleDeg)}`;
}

export function createMeasureTool(): Tool {
  let start: Vec | null = null;
  let end: Vec | null = null;

  // Label metrics are cached: they only change when the text or DPR changes,
  // so the overlay does not re-measure text every frame.
  const run: TextRun = {
    text: '',
    font: 'mono',
    size: 12,
    bold: false,
    italic: false,
    align: 'center',
    maxWidth: null,
    lineHeight: 1.2,
  };
  let shownText = '';
  let shownDpr = 0;
  let textW = 0;
  let textH = 0;

  function clear(editor: Editor): void {
    if (start === null && end === null) return;
    start = null;
    end = null;
    editor.renderer.invalidate('overlay');
  }

  return {
    id: 'measure',
    cursor: 'crosshair',
    oneShot: false,

    onExit(editor) {
      clear(editor);
    },

    onCancel(editor) {
      clear(editor);
    },

    onPointerDown(editor, p) {
      start = p.world;
      end = p.world;
      editor.renderer.invalidate('overlay');
    },

    onPointerMove(editor, p) {
      if (!start) return;
      end = snapMeasureEnd(start, p.world, p.shift);
      editor.renderer.invalidate('overlay');
    },

    onPointerUp(editor) {
      clear(editor);
    },

    drawOverlay(_editor, painter: Painter, view) {
      if (!start || !end) return;
      const dpr = view.dpr;
      const ax = (start.x - view.originX) * view.scale;
      const ay = (start.y - view.originY) * view.scale;
      const bx = (end.x - view.originX) * view.scale;
      const by = (end.y - view.originY) * view.scale;

      painter.save();
      painter.setTransform(0, 0, 0, 1);
      painter.beginPath();
      painter.moveTo(ax, ay);
      painter.lineTo(bx, by);
      painter.stroke(SELECTION_COLOR, { width: 1.5 * dpr, cap: 'round' });
      painter.beginPath();
      painter.ellipse(ax, ay, 3 * dpr, 3 * dpr);
      painter.ellipse(bx, by, 3 * dpr, 3 * dpr);
      painter.fill(SELECTION_COLOR);

      const text = formatMeasurement(measureLine(start, end));
      if (text !== shownText || dpr !== shownDpr) {
        shownText = text;
        shownDpr = dpr;
        run.text = text;
        run.size = 12 * dpr;
        const metrics = painter.measureText(run);
        textW = metrics.w;
        textH = metrics.h;
      }

      const padX = 6 * dpr;
      const padY = 3 * dpr;
      const cx = (ax + bx) / 2;
      const cy = (ay + by) / 2 - 14 * dpr;
      painter.beginPath();
      painter.roundRect(cx - textW / 2 - padX, cy - textH / 2 - padY, textW + padX * 2, textH + padY * 2, textH / 2 + padY);
      painter.fill(SELECTION_COLOR);
      painter.drawText(run, cx, cy - textH / 2, '#ffffff');
      painter.restore();
    },
  };
}
