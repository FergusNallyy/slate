// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Editor } from '@/editor';
import type { ToolManager } from '@/tools/ToolManager';
import type { GeoKind, ToolId } from '@/core/types';
import { mountToolbar } from './toolbar';
import { TOOL_SETTINGS_KEY, sanitiseSaved } from './tool-settings';

function stubTools(initial: ToolId = 'select') {
  let id: ToolId = initial;
  const subs = new Set<(id: ToolId) => void>();
  return {
    get currentId() {
      return id;
    },
    setTool: vi.fn((next: ToolId) => {
      id = next;
      subs.forEach((f) => f(id));
    }),
    subscribe(fn: (id: ToolId) => void) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  } as unknown as ToolManager & { setTool: ReturnType<typeof vi.fn> };
}

function fakeDraw(over: Record<string, unknown> = {}) {
  const style: Record<string, unknown> = { stroke: 't:ink', strokeWidth: 'm', smoothing: 0.5, thinning: 0.5, taper: true, ...over };
  return {
    style,
    setStyle: vi.fn((p: Record<string, unknown>) => Object.assign(style, p)),
  };
}

function memoryStorage(initial?: unknown) {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(TOOL_SETTINGS_KEY, JSON.stringify(initial));
  return {
    data,
    api: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) },
  };
}

function setup(opts: { saved?: unknown; throwing?: boolean } = {}) {
  const draw = fakeDraw();
  const highlighter = fakeDraw({ stroke: 't:accent4', strokeWidth: 'xl', thinning: 0, taper: false });
  const eraser = { mode: 'object', setMode: vi.fn(function (this: { mode: string }, m: string) { eraser.mode = m; }) };
  const arrow = { routing: 'straight' };
  const registry: Record<string, unknown> = { draw, highlighter, eraser, arrow };
  let kind: GeoKind = 'rect';
  const shapeTool = { get kind() { return kind; }, setKind: vi.fn((k: GeoKind) => { kind = k; }) };
  const tools = stubTools();
  const mem = memoryStorage(opts.saved);
  const storage = opts.throwing
    ? () => ({
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      })
    : () => mem.api;

  const host = document.createElement('div');
  host.tabIndex = 0;
  document.body.appendChild(host);
  const editor = { host } as unknown as Editor;
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const handle = mountToolbar(parent, editor, tools, shapeTool, { getTool: (id) => registry[id], storage });
  const btn = (id: string): HTMLButtonElement => parent.querySelector(`[data-tool="${id}"]`) as HTMLButtonElement;
  const popover = (): HTMLElement | null => document.querySelector('.sl-tset');
  const rightClick = (id: string): void => {
    btn(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
  };
  return { draw, highlighter, eraser, arrow, shapeTool, tools, mem, handle, btn, popover, rightClick, parent, host };
}

beforeEach(() => {
  document.body.innerHTML = '';
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('tool settings popover', () => {
  it('opens for the right-clicked tool, selects it, and labels the dialog', () => {
    const s = setup();
    s.rightClick('draw');
    const p = s.popover()!;
    expect(p).toBeTruthy();
    expect(p.getAttribute('role')).toBe('dialog');
    expect(p.getAttribute('aria-label')).toBe('Pen settings');
    expect(p.dataset.tool).toBe('draw');
    expect(s.tools.setTool).toHaveBeenCalledWith('draw');
    s.rightClick('eraser');
    expect(document.querySelectorAll('.sl-tset')).toHaveLength(1);
    expect(s.popover()!.dataset.tool).toBe('eraser');
  });

  it('opens from the keyboard (ContextMenu key and Shift+F10)', () => {
    const s = setup();
    s.btn('arrow').focus();
    s.btn('arrow').dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }));
    expect(s.popover()!.dataset.tool).toBe('arrow');
    s.handle.settings.close(false);
    s.btn('eraser').dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    expect(s.popover()!.dataset.tool).toBe('eraser');
  });

  it('opens on long-press of a touch pointer and swallows the click', () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      const ev = new Event('pointerdown', { bubbles: true }) as Event & { pointerType: string; clientX: number; clientY: number };
      Object.assign(ev, { pointerType: 'touch', clientX: 5, clientY: 5 });
      s.btn('highlighter').dispatchEvent(ev);
      vi.advanceTimersByTime(600);
      expect(s.popover()!.dataset.tool).toBe('highlighter');
      s.tools.setTool.mockClear();
      s.btn('highlighter').click();
      expect(s.tools.setTool).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('changing size calls setStyle with the width and updates the pressed option', () => {
    const s = setup();
    s.rightClick('draw');
    const large = s.popover()!.querySelector<HTMLButtonElement>('.sl-tset-sizes [data-value="l"]')!;
    large.click();
    expect(s.draw.setStyle).toHaveBeenCalledWith({ strokeWidth: 'l' });
    expect(large.getAttribute('aria-checked')).toBe('true');
  });

  it('colour swatches, sliders and taper all route through setStyle', () => {
    const s = setup();
    s.rightClick('draw');
    const p = s.popover()!;
    p.querySelector<HTMLButtonElement>('[aria-label="Colour accent3"]')!.click();
    expect(s.draw.setStyle).toHaveBeenCalledWith({ stroke: 't:accent3' });

    const smooth = p.querySelector<HTMLInputElement>('input[type="range"]')!;
    smooth.value = '80';
    smooth.dispatchEvent(new Event('input', { bubbles: true }));
    expect(s.draw.setStyle).toHaveBeenCalledWith({ smoothing: 0.8 });

    const taper = p.querySelector<HTMLInputElement>('input[role="switch"]')!;
    taper.checked = false;
    taper.dispatchEvent(new Event('change', { bubbles: true }));
    expect(s.draw.setStyle).toHaveBeenCalledWith({ taper: false });

    const custom = p.querySelector<HTMLInputElement>('input[type="color"]')!;
    custom.value = '#336699';
    custom.dispatchEvent(new Event('input', { bubbles: true }));
    expect(s.draw.setStyle).toHaveBeenCalledWith({ stroke: '#336699' });
  });

  it('every input has an accessible name', () => {
    const s = setup();
    s.rightClick('draw');
    for (const input of s.popover()!.querySelectorAll<HTMLInputElement>('input')) {
      const named = input.getAttribute('aria-label') || (input.id && document.querySelector(`label[for="${input.id}"]`)) || input.closest('label');
      expect(named).toBeTruthy();
    }
  });

  it('eraser mode toggle calls setMode', () => {
    const s = setup();
    s.rightClick('eraser');
    const slice = s.popover()!.querySelector<HTMLButtonElement>('[data-value="slice"]')!;
    expect(slice.getAttribute('aria-label')).toBe('Partial (cut through)');
    slice.click();
    expect(s.eraser.setMode).toHaveBeenCalledWith('slice');
    s.popover()!.querySelector<HTMLButtonElement>('[data-value="object"]')!.click();
    expect(s.eraser.setMode).toHaveBeenLastCalledWith('object');
  });

  it('arrow routing is written to the tool', () => {
    const s = setup();
    s.rightClick('arrow');
    s.popover()!.querySelector<HTMLButtonElement>('[data-value="curved"]')!.click();
    expect(s.arrow.routing).toBe('curved');
  });

  it('shapes: shows all kinds and sets the kind', () => {
    const s = setup();
    s.rightClick('geo');
    const opts = s.popover()!.querySelectorAll<HTMLButtonElement>('.sl-tset-geos [role="radio"]');
    expect(opts).toHaveLength(12);
    s.popover()!.querySelector<HTMLButtonElement>('[data-value="star"]')!.click();
    expect(s.shapeTool.setKind).toHaveBeenCalledWith('star');
    expect(s.btn('geo').getAttribute('aria-label')).toBe('Shapes, Star');
  });

  it('tools without options show a description rather than nothing', () => {
    const s = setup();
    s.rightClick('laser');
    const p = s.popover()!;
    expect(p.getAttribute('aria-label')).toBe('Laser pointer settings');
    expect(p.textContent).toContain('Laser pointer');
    expect(p.textContent).toContain('L');
    expect(p.querySelector('.sl-tset-note')!.textContent!.length).toBeGreaterThan(10);
  });

  it('persists changes and restores them on the next mount', () => {
    const s = setup();
    s.rightClick('draw');
    s.popover()!.querySelector<HTMLButtonElement>('[data-value="xl"]')!.click();
    s.rightClick('eraser');
    s.popover()!.querySelector<HTMLButtonElement>('[data-value="slice"]')!.click();
    const saved = JSON.parse(s.mem.data.get(TOOL_SETTINGS_KEY)!);
    expect(saved.draw.strokeWidth).toBe('xl');
    expect(saved.eraser.mode).toBe('slice');

    document.body.innerHTML = '';
    const again = setup({ saved });
    expect(again.draw.setStyle).toHaveBeenCalledWith(expect.objectContaining({ strokeWidth: 'xl' }));
    expect(again.eraser.setMode).toHaveBeenCalledWith('slice');
    expect(again.eraser.mode).toBe('slice');
  });

  it('ignores corrupt or hostile saved data', () => {
    expect(sanitiseSaved('draw', { stroke: 'javascript:1', strokeWidth: 'huge', smoothing: 9, taper: 'yes' })).toEqual({ smoothing: 1 });
    expect(sanitiseSaved('eraser', { mode: 'nuke' })).toEqual({});
    const s = setup({ saved: { draw: { strokeWidth: 'bogus' }, eraser: 42 } });
    expect(s.draw.setStyle).not.toHaveBeenCalled();
  });

  it('survives storage that throws', () => {
    const s = setup({ throwing: true });
    expect(() => {
      s.rightClick('draw');
      s.popover()!.querySelector<HTMLButtonElement>('[data-value="s"]')!.click();
    }).not.toThrow();
    expect(s.draw.setStyle).toHaveBeenCalledWith({ strokeWidth: 's' });
  });

  it('Escape closes and returns focus to the button', () => {
    const s = setup();
    s.btn('draw').focus();
    s.rightClick('draw');
    expect(s.popover()!.contains(document.activeElement)).toBe(true);
    (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(s.popover()).toBeNull();
    expect(document.activeElement).toBe(s.btn('draw'));
  });

  it('the close button and an outside pointerdown dismiss it', () => {
    const s = setup();
    s.rightClick('draw');
    s.popover()!.querySelector<HTMLButtonElement>('.sl-tset-close')!.click();
    expect(s.popover()).toBeNull();
    expect(document.activeElement).toBe(s.btn('draw'));
    s.rightClick('eraser');
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(s.popover()).toBeNull();
  });

  it('marks configurable tools in the tooltip', () => {
    const s = setup();
    expect(s.btn('draw').title).toContain('Right-click for settings');
    expect(s.btn('draw').dataset.hasSettings).toBe('true');
    expect(s.btn('select').title).not.toContain('Right-click');
  });

  it('destroy removes an open popover', () => {
    const s = setup();
    s.rightClick('draw');
    s.handle.destroy();
    expect(document.querySelector('.sl-tset')).toBeNull();
  });
});
