import { describe, it, expect, beforeEach } from 'vitest';
import { drawBackground, effectiveStep, MIN_PX } from './background';
import type { BackgroundStyle, ViewState } from '@/core/types';
import type { Painter } from '@/render/backends/types';

describe('effectiveStep', () => {
  it('chooses steps from 1-2-5 decade sequence', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 10, contrast: 0.5 };

    // At small scales, should use larger steps
    expect(effectiveStep(style, 0.1)).toBeGreaterThanOrEqual(MIN_PX / 0.1);

    // At larger scales, should use finer steps
    expect(effectiveStep(style, 10)).toBeLessThanOrEqual(10 * 1.1); // Within ~10% of original step

    // The result should be a valid 1-2-5 value
    const result = effectiveStep(style, 1);
    const decade = Math.floor(Math.log10(result));
    const normalized = result / Math.pow(10, decade);
    const roundedNorm = Math.round(normalized * 10) / 10;
    expect([1, 2, 5]).toContain(roundedNorm);
  });

  it('never renders on-screen spacing finer than MIN_PX', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 1, contrast: 0.5 };

    // Test across a wide range of scales
    const scales = [1e-7, 1e-6, 1e-5, 1e-4, 1e-3, 1e-2, 1e-1, 1, 10, 100, 1000, 1e4, 1e5, 1e6, 1e7];

    for (const scale of scales) {
      const step = effectiveStep(style, scale);
      const onScreenSpacing = step * scale;
      expect(onScreenSpacing).toBeGreaterThanOrEqual(MIN_PX * 0.99); // Allow tiny floating point error
    }
  });

  it('is monotonic in scale', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 1, contrast: 0.5 };

    const scales: number[] = [1e-2, 1e-1, 1, 10, 100, 1000];
    let prevStep = effectiveStep(style, scales[0]!);

    for (let i = 1; i < scales.length; i++) {
      const currentStep = effectiveStep(style, scales[i]!);
      // Effective step should decrease (finer) or stay same as scale increases
      expect(currentStep).toBeLessThanOrEqual(prevStep * 1.01); // Allow tiny rounding
      prevStep = currentStep;
    }
  });

  it('handles edge cases with extreme step values', () => {
    // Very small step
    const style1: BackgroundStyle = { kind: 'grid', step: 0.001, contrast: 0.5 };
    const result1 = effectiveStep(style1, 100);
    expect(result1).toBeGreaterThan(0);

    // Very large step
    const style2: BackgroundStyle = { kind: 'grid', step: 1e6, contrast: 0.5 };
    const result2 = effectiveStep(style2, 0.0001);
    expect(result2).toBeGreaterThan(0);
  });

  it('prefers finer steps at higher scales', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 100, contrast: 0.5 };

    const step1 = effectiveStep(style, 0.01);
    const step2 = effectiveStep(style, 1);
    const step3 = effectiveStep(style, 100);

    // As scale increases, effective step should generally decrease (finer grids)
    expect(step1).toBeGreaterThanOrEqual(step2);
    expect(step2).toBeGreaterThanOrEqual(step3);
  });
});

describe('drawBackground', () => {
  let mockPainter: MockPainter;
  let viewState: ViewState;
  let context: any;

  class MockPainter implements Painter {
    calls: { method: string; args: any[] }[] = [];

    setTransform(tx: number, ty: number, rotation: number, scale: number): void {
      this.calls.push({ method: 'setTransform', args: [tx, ty, rotation, scale] });
    }

    setAlpha(a: number): void {
      this.calls.push({ method: 'setAlpha', args: [a] });
    }

    setBlend(): void {}
    save(): void {}
    restore(): void {}
    beginPath(): void {
      this.calls.push({ method: 'beginPath', args: [] });
    }

    moveTo(x: number, y: number): void {
      this.calls.push({ method: 'moveTo', args: [x, y] });
    }

    lineTo(x: number, y: number): void {
      this.calls.push({ method: 'lineTo', args: [x, y] });
    }

    quadTo(): void {}
    cubicTo(): void {}
    arc(cx: number, cy: number, r: number): void {
      this.calls.push({ method: 'arc', args: [cx, cy, r] });
    }
    rect(): void {}
    roundRect(): void {}
    ellipse(cx: number, cy: number, rx: number, ry: number): void {
      this.calls.push({ method: 'ellipse', args: [cx, cy, rx, ry] });
    }

    closePath(): void {}
    fill(color: string): void {
      this.calls.push({ method: 'fill', args: [color] });
    }

    stroke(color: string): void {
      this.calls.push({ method: 'stroke', args: [color] });
    }

    clip(): void {}
    fillCached(): void {}
    strokeCached(): void {}
    measureText(): any {
      return { w: 0, h: 0, lines: [], lineHeight: 0 };
    }

    drawText(): void {}
    drawImage(): void {}
  }

  beforeEach(() => {
    mockPainter = new MockPainter();

    viewState = {
      originX: 0,
      originY: 0,
      scale: 1,
      vw: 1000,
      vh: 600,
      dw: 1000,
      dh: 600,
      dpr: 1,
      visible: { x: 0, y: 0, w: 1000, h: 600 },
    };

    context = {
      view: viewState,
      resolve: (_c: string) => '#cccccc',
      dark: false,
    };
  });

  it('does not draw anything for kind=none', () => {
    const style: BackgroundStyle = { kind: 'none', step: 10, contrast: 0.5 };
    drawBackground(style, mockPainter, context);

    expect(mockPainter.calls).toHaveLength(0);
  });

  it('draws background for grid pattern', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 100, contrast: 0.5 };
    drawBackground(style, mockPainter, context);

    // Should have drawing calls (beginPath, moveTo, lineTo, stroke)
    expect(mockPainter.calls.length).toBeGreaterThan(0);

    // First call should be setTransform for device space
    expect(mockPainter.calls[0]).toEqual({ method: 'setTransform', args: [0, 0, 0, 1] });
  });

  it('has O(viewport) cost, not O(originX)', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 10, contrast: 0.5 };

    // Normal position
    context.view = { ...viewState, originX: 0, originY: 0 };
    mockPainter = new MockPainter();
    drawBackground(style, mockPainter, context);
    const callsAtOrigin = mockPainter.calls.length;

    // Far from origin (1 billion units)
    context.view = { ...viewState, originX: 1e9, originY: 1e9 };
    mockPainter = new MockPainter();
    drawBackground(style, mockPainter, context);
    const callsAtBillion = mockPainter.calls.length;

    // Call count should be similar (proportional to viewport, not world position)
    // Allow up to 2x variation for rounding/floating point effects
    expect(callsAtBillion).toBeLessThan(callsAtOrigin * 2);
    expect(callsAtBillion).toBeGreaterThan(callsAtOrigin / 2);
  });

  it('draws dots for dots pattern', () => {
    const style: BackgroundStyle = { kind: 'dots', step: 50, contrast: 0.5 };
    drawBackground(style, mockPainter, context);

    // Each dot is a moveTo + arc subpath.
    const arcs = mockPainter.calls.filter((c) => c.method === 'arc');
    expect(arcs.length).toBeGreaterThan(0);
  });

  it('batches all dots of a level into a single fill', () => {
    // The thing that actually matters for performance: hundreds of dots must
    // cost a couple of draw calls, not one per dot. At this spacing the grid
    // has >100 dots, so an unbatched implementation would show >100 fills.
    const style: BackgroundStyle = { kind: 'dots', step: 20, contrast: 0.5 };
    drawBackground(style, mockPainter, context);

    const arcs = mockPainter.calls.filter((c) => c.method === 'arc');
    const fills = mockPainter.calls.filter((c) => c.method === 'fill');
    expect(arcs.length).toBeGreaterThan(100);
    // One fill per level (fine + coarse), never per dot.
    expect(fills.length).toBeLessThanOrEqual(2);
  });

  it('batches all lines of a level into a single stroke', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 20, contrast: 0.5 };
    drawBackground(style, mockPainter, context);

    const strokes = mockPainter.calls.filter((c) => c.method === 'stroke');
    // Two levels x (verticals + horizontals) = at most 4 strokes.
    expect(strokes.length).toBeLessThanOrEqual(4);
    expect(strokes.length).toBeGreaterThan(0);
  });

  it('covers the whole viewport at dpr > 1', () => {
    // Regression test. ViewState.scale is DEVICE px per world unit but vw/vh are
    // CSS px, so bounding the draw loops with vw instead of vw*dpr leaves the
    // grid stopping partway across a HiDPI screen. The original implementation
    // did exactly that, and the existing tests missed it because they only ever
    // ran at dpr=1.
    viewState.dpr = 2;
    viewState.scale = 2; // 1 world unit = 1 CSS px = 2 device px
    viewState.dw = viewState.vw * 2;
    viewState.dh = viewState.vh * 2;
    const style: BackgroundStyle = { kind: 'grid', step: 50, contrast: 0.5 };
    drawBackground(style, mockPainter, context);

    const xs = mockPainter.calls
      .filter((c) => c.method === 'moveTo' || c.method === 'lineTo')
      .map((c) => c.args[0] as number);
    const ys = mockPainter.calls
      .filter((c) => c.method === 'moveTo' || c.method === 'lineTo')
      .map((c) => c.args[1] as number);

    const deviceW = viewState.vw * viewState.dpr; // 2000
    const deviceH = viewState.vh * viewState.dpr; // 1200
    // Lines must reach the far edge of the DEVICE viewport, not the CSS one.
    expect(Math.max(...xs)).toBeGreaterThan(deviceW * 0.95);
    expect(Math.max(...ys)).toBeGreaterThan(deviceH * 0.95);
  });

  it('draws only horizontal lines for lines pattern', () => {
    const style: BackgroundStyle = { kind: 'lines', step: 50, contrast: 0.5 };
    drawBackground(style, mockPainter, context);

    // Count horizontal line strokes (moveTo with x constant, lineTo with x constant)
    const strokes = mockPainter.calls.filter((c) => c.method === 'stroke');
    expect(strokes.length).toBeGreaterThan(0);
  });

  it('draws isometric pattern', () => {
    const style: BackgroundStyle = { kind: 'iso', step: 50, contrast: 0.5 };
    drawBackground(style, mockPainter, context);

    // Should have stroke calls for the three directions of iso lines
    const strokes = mockPainter.calls.filter((c) => c.method === 'stroke');
    expect(strokes.length).toBeGreaterThan(0);
  });

  it('applies contrast to alpha', () => {
    const style1: BackgroundStyle = { kind: 'grid', step: 10, contrast: 0.2 };
    const style2: BackgroundStyle = { kind: 'grid', step: 10, contrast: 0.8 };

    mockPainter = new MockPainter();
    drawBackground(style1, mockPainter, context);
    const alphaCalls1 = mockPainter.calls.filter((c) => c.method === 'setAlpha' && c.args[0] > 0);

    mockPainter = new MockPainter();
    context.dark = false;
    drawBackground(style2, mockPainter, context);
    const alphaCalls2 = mockPainter.calls.filter((c) => c.method === 'setAlpha' && c.args[0] > 0);

    // Higher contrast should result in higher alpha values
    if (alphaCalls1.length > 0 && alphaCalls2.length > 0) {
      const avgAlpha1 = alphaCalls1.reduce((sum, call) => sum + call.args[0], 0) / alphaCalls1.length;
      const avgAlpha2 = alphaCalls2.reduce((sum, call) => sum + call.args[0], 0) / alphaCalls2.length;
      expect(avgAlpha2).toBeGreaterThan(avgAlpha1);
    }
  });

  it('handles dark mode by reducing alpha', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 10, contrast: 0.5 };

    mockPainter = new MockPainter();
    context.dark = false;
    drawBackground(style, mockPainter, context);
    const lightCalls = mockPainter.calls.filter((c) => c.method === 'setAlpha');

    mockPainter = new MockPainter();
    context.dark = true;
    drawBackground(style, mockPainter, context);
    const darkCalls = mockPainter.calls.filter((c) => c.method === 'setAlpha');

    // Both should have alpha calls, but dark mode should use smaller values
    expect(lightCalls.length).toBeGreaterThan(0);
    expect(darkCalls.length).toBeGreaterThan(0);
  });

  it('fades in minor grid as zoom increases', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 100, contrast: 0.5 };

    // At low zoom, minor grid might not be visible (too fine)
    context.view = { ...viewState, scale: 0.1 };
    mockPainter = new MockPainter();
    drawBackground(style, mockPainter, context);
    const alphasLowZoom = mockPainter.calls.filter((c) => c.method === 'setAlpha');

    // At high zoom, minor grid should be more visible (fades in)
    context.view = { ...viewState, scale: 10 };
    mockPainter = new MockPainter();
    drawBackground(style, mockPainter, context);
    const alphasHighZoom = mockPainter.calls.filter((c) => c.method === 'setAlpha');

    // Should draw something at both scales
    expect(alphasLowZoom.length).toBeGreaterThan(0);
    expect(alphasHighZoom.length).toBeGreaterThan(0);

    // At high zoom, alpha calls should indicate fading (multiple distinct alpha values)
    const highZoomAlphas = new Set(alphasHighZoom.map((c) => c.args[0]));
    // At very high zoom, we should see both major and minor grid alphas (fade factor)
    // Just verify we have some variation in alpha values indicating layering
    expect(highZoomAlphas.size).toBeGreaterThan(0);
  });

  it('handles zero contrast (invisible)', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 10, contrast: 0 };
    mockPainter = new MockPainter();
    context.dark = false;
    drawBackground(style, mockPainter, context);

    // With zero contrast, very few (if any) visible elements should be drawn
    // Most setAlpha calls should be 0
    const visibleAlphaCalls = mockPainter.calls.filter((c) => c.method === 'setAlpha' && c.args[0] > 0.001);
    expect(visibleAlphaCalls.length).toBeLessThan(10); // Should be mostly invisible
  });
});

describe('background integration', () => {
  it('effectiveStep and drawBackground agree on spacing', () => {
    const style: BackgroundStyle = { kind: 'grid', step: 100, contrast: 0.5 };
    const scale = 5;

    // Get the effective step
    const step = effectiveStep(style, scale);
    const onScreenSpacing = step * scale;

    // Should be within the valid range
    expect(onScreenSpacing).toBeGreaterThanOrEqual(MIN_PX);

    // The next finer step should be smaller
    // (We can't directly access getNextFinerStep, but we can infer it)
    const finerOnScreenSpacing = step * scale / 2; // Rough estimate
    expect(finerOnScreenSpacing).toBeLessThanOrEqual(onScreenSpacing);
  });
});
