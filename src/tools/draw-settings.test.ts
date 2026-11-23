import { describe, expect, it } from 'vitest';
import type { DrawShape, Pointer, Vec } from '@/core/types';
import type { Editor } from '@/editor';
import { createDrawTool, defaultDrawStyle, streamlineFactor, streamlinePoint } from '@/tools/draw';

describe('streamline', () => {
  it('passes raw samples through at smoothing 0', () => {
    expect(streamlinePoint({ x: 0, y: 0 }, { x: 10, y: 4 }, 0)).toEqual({ x: 10, y: 4 });
  });
  it('moves only part of the way at higher smoothing, and never stalls', () => {
    const half = streamlinePoint({ x: 0, y: 0 }, { x: 10, y: 0 }, 0.5);
    const full = streamlinePoint({ x: 0, y: 0 }, { x: 10, y: 0 }, 1);
    expect(half.x).toBeGreaterThan(full.x);
    expect(full.x).toBeGreaterThan(0);
    expect(streamlineFactor(5)).toBeLessThan(1);
  });
});

describe('default pen settings', () => {
  it('pen varies and tapers; highlighter is uniform', () => {
    expect(defaultDrawStyle(false)).toMatchObject({ thinning: 0.5, taper: true });
    expect(defaultDrawStyle(true)).toMatchObject({ thinning: 0, taper: false });
  });
});

/** Just enough editor for the pen tool. */
function fakeEditor(zoom: number) {
  const added: DrawShape[] = [];
  const previews: unknown[][] = [];
  const editor = {
    renderer: {
      view: { scale: zoom * 2, dpr: 2 },
      setPreview: (s: unknown[]) => previews.push(s),
    },
    store: {
      transact: (_label: string, fn: (tx: { add(s: Partial<DrawShape>): void }) => void) =>
        fn({ add: (s) => added.push(s as DrawShape) }),
    },
  } as unknown as Editor;
  return { editor, added, previews };
}

const ptr = (world: Vec, type: Pointer['type'] = 'mouse', pressure = 0.5): Pointer =>
  ({ world, screen: world, type, pressure, buttons: 1 }) as unknown as Pointer;

function drawLine(tool: ReturnType<typeof createDrawTool>, editor: Editor, wobble = 0): void {
  tool.onPointerDown?.(editor, ptr({ x: 0, y: 0 }));
  for (let i = 1; i <= 40; i++) {
    const p = ptr({ x: i * 5, y: i % 2 ? wobble : -wobble });
    tool.onPointerMove?.(editor, p, [p]);
  }
  tool.onPointerUp?.(editor, ptr({ x: 200, y: 0 }));
}

describe('pen tool commit', () => {
  it('records the zoom it was drawn at, so width feels the same on screen', () => {
    for (const z of [0.25, 1, 8]) {
      const { editor, added } = fakeEditor(z);
      const tool = createDrawTool('draw');
      drawLine(tool, editor);
      expect(added).toHaveLength(1);
      expect(added[0]?.widthScale).toBeCloseTo(1 / z);
    }
  });

  it('captures the pen settings on the stroke', () => {
    const { editor, added } = fakeEditor(1);
    const tool = createDrawTool('draw');
    tool.setStyle({ thinning: 0.2, taper: false });
    drawLine(tool, editor);
    expect(added[0]?.ink).toEqual({ thinning: 0.2, taper: false });
  });

  it('ends exactly where the pen lifted, despite stabilisation lag', () => {
    const { editor, added } = fakeEditor(1);
    const tool = createDrawTool('draw');
    tool.setStyle({ smoothing: 1 });
    drawLine(tool, editor);
    const s = added[0] as DrawShape;
    const last = s.points[s.points.length - 1] as Vec;
    expect(s.x + last.x).toBeCloseTo(200);
    expect(s.y + last.y).toBeCloseTo(0);
  });

  it('smoothing flattens wobble', () => {
    const spread = (smoothing: number): number => {
      const { editor, added } = fakeEditor(1);
      const tool = createDrawTool('draw');
      tool.setStyle({ smoothing });
      drawLine(tool, editor, 2);
      const s = added[0] as DrawShape;
      const ys = s.points.slice(2, -2).map((q) => q.y + s.y);
      return Math.max(...ys) - Math.min(...ys);
    };
    expect(spread(0.8)).toBeLessThan(spread(0) * 0.6);
  });
});
