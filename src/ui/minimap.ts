/**
 * Minimap: a small overview of the board's content with a draggable viewport
 * rectangle.
 *
 * Two layers, kept separate on purpose:
 *  - Pure maths (exported, unit-tested): the world <-> minimap mapping, the
 *    viewport indicator, the drag/centre maths and the draw-list selection.
 *  - mountMinimap(): builds the DOM once, updates it in place, and removes
 *    every listener, observer and timer in destroy().
 *
 * WHAT IS DRAWN, AND WHAT IT COSTS
 * --------------------------------
 * The map shows the CONTENT bounds (hidden shapes excluded), never the camera
 * region, so it does not change as you pan. That has a useful consequence: a
 * camera move cannot change the picture. The picture lives on a small canvas
 * and is redrawn only when the document changes; the viewport rectangle is a
 * plain DOM element repositioned on camera moves (one rAF-coalesced style
 * write, no canvas work at all).
 *
 * Caps (a naive minimap that redraws every shape every frame is slower than
 * the canvas it summarises):
 *  - MINIMAP_MAX_SHAPES = 2000 shapes drawn as rects, LARGEST FIRST by
 *    bounding diagonal.
 *  - MINIMAP_MIN_PX = 1: a shape whose longest side maps to under one pixel
 *    is not drawn as a rect. It, and anything past the cap, is counted into a
 *    per-pixel density grid (dustGrid) and painted as a dot instead, so a
 *    large zoomed-out board still shows where the work is.
 *  - Redraws are throttled: at most one per MINIMAP_MIN_INTERVAL_MS (120ms),
 *    and the wait stretches to 6x the cost of the previous redraw so a slow
 *    board can never spend more than ~1/7 of the main thread here.
 *  - Per-shape bounds are cached in a WeakMap keyed by the shape object. The
 *    store replaces a shape object on every change, so only edited shapes are
 *    re-measured and a redraw on an unchanged 20k board is one linear pass.
 */

import type { Camera, Rect, Shape, Vec } from '@/core/types';
import type { Editor } from '@/editor';
import { scaleOf } from '@/core/camera';
import { shapeBounds } from '@/core/navigation';
import './panels.css';

// ---------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------

export const MINIMAP_MAX_SHAPES = 2000;
export const MINIMAP_MIN_PX = 1;
export const MINIMAP_MIN_INTERVAL_MS = 120;
export const MINIMAP_COST_FACTOR = 6;

// ---------------------------------------------------------------------------
// Pure maths
// ---------------------------------------------------------------------------

/**
 * World point (cx, cy) maps to the centre of the minimap, and `scale` is minimap
 * px per world unit. World coordinates are always reduced against (cx, cy) in
 * float64 BEFORE scaling, so a board sitting at 1e9 maps as exactly as one at
 * the origin.
 */
export interface MinimapMapping {
  cx: number;
  cy: number;
  scale: number;
  w: number;
  h: number;
}

function isFiniteRect(r: Rect): boolean {
  return Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h);
}

/**
 * Fit `content` into a w x h minimap with `pad` px of margin. A null or
 * non-finite content rect (empty board) falls back to `fallback` (the
 * viewport). The extent is floored at one world unit so a single point or a
 * zero-area line cannot ask for an infinite scale.
 */
export function fitMinimap(content: Rect | null, fallback: Rect, w: number, h: number, pad = 8): MinimapMapping {
  const box = content !== null && isFiniteRect(content) ? content : fallback;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const availW = Math.max(w - 2 * pad, 1);
  const availH = Math.max(h - 2 * pad, 1);
  const spanW = Math.max(box.w, 1);
  const spanH = Math.max(box.h, 1);
  let scale = Math.min(availW / spanW, availH / spanH);
  if (!Number.isFinite(scale) || scale <= 0) scale = 1;
  return { cx, cy, scale, w, h };
}

export function worldToMinimap(m: MinimapMapping, p: Vec): Vec {
  return { x: (p.x - m.cx) * m.scale + m.w / 2, y: (p.y - m.cy) * m.scale + m.h / 2 };
}

export function minimapToWorld(m: MinimapMapping, p: Vec): Vec {
  return { x: m.cx + (p.x - m.w / 2) / m.scale, y: m.cy + (p.y - m.h / 2) / m.scale };
}

export function rectToMinimap(m: MinimapMapping, r: Rect): Rect {
  const a = worldToMinimap(m, { x: r.x, y: r.y });
  return { x: a.x, y: a.y, w: r.w * m.scale, h: r.h * m.scale };
}

/** The world rect on screen, with no margin (unlike camera.ts#visibleRect). */
export function viewportWorldRect(cam: Camera, vw: number, vh: number): Rect {
  const s = scaleOf(cam);
  const w = vw / s;
  const h = vh / s;
  return { x: cam.cx - w / 2, y: cam.cy - h / 2, w, h };
}

export interface Indicator extends Rect {
  /** True when the real viewport is entirely off the map; the rect is then a pinned marker. */
  offscreen: boolean;
}

const MIN_INDICATOR = 8;

/**
 * Clamp the viewport rect (already in minimap px) to the map. Partly visible
 * rects are clipped; a rect wholly outside is pinned to the nearest edge as a
 * small marker so the user can still see which way they have wandered.
 */
export function clampIndicator(r: Rect, w: number, h: number): Indicator {
  const x0 = Math.max(r.x, 0);
  const y0 = Math.max(r.y, 0);
  const x1 = Math.min(r.x + r.w, w);
  const y1 = Math.min(r.y + r.h, h);
  if (x1 > x0 && y1 > y0) return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, offscreen: false };
  const mw = Math.min(MIN_INDICATOR, w);
  const mh = Math.min(MIN_INDICATOR, h);
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return {
    x: Math.min(Math.max(cx - mw / 2, 0), w - mw),
    y: Math.min(Math.max(cy - mh / 2, 0), h - mh),
    w: mw,
    h: mh,
    offscreen: true,
  };
}

/**
 * Where the camera centre should go while the pointer is at `pointer` (minimap
 * px). `grab` is the pointer's offset from the rect centre at pointer-down, so
 * dragging the rect by its corner does not snap the centre under the cursor;
 * a click outside the rect passes {0,0} and centres there.
 */
export function centreForPointer(m: MinimapMapping, pointer: Vec, grab: Vec = { x: 0, y: 0 }): Vec {
  return minimapToWorld(m, { x: pointer.x - grab.x, y: pointer.y - grab.y });
}

/** The camera after dragging the viewport rect: same zoom, new centre. */
export function dragCamera(cam: Camera, m: MinimapMapping, pointer: Vec, grab?: Vec): Camera {
  const c = centreForPointer(m, pointer, grab);
  return { ...cam, cx: c.x, cy: c.y };
}

export interface DrawItem {
  id: string;
  bounds: Rect;
  frame: boolean;
}

/**
 * The shapes to draw, in draw order. Drops anything whose longest side is under
 * `minPx` on the map, then keeps the `cap` largest by diagonal. Largest-first is
 * also the right paint order: frames and big backdrops land underneath.
 * Every shape gets the exact size test; no spatial query is involved.
 */
export function pickDrawList(
  items: readonly DrawItem[],
  scale: number,
  cap = MINIMAP_MAX_SHAPES,
  minPx = MINIMAP_MIN_PX,
): DrawItem[] {
  const out: DrawItem[] = [];
  for (const it of items) {
    if (Math.max(it.bounds.w, it.bounds.h) * scale >= minPx) out.push(it);
  }
  out.sort((a, b) => Math.hypot(b.bounds.w, b.bounds.h) - Math.hypot(a.bounds.w, a.bounds.h));
  if (out.length > cap) out.length = cap;
  return out;
}

/**
 * Shapes too small (or too many) to draw individually still have to show up,
 * or a large board's minimap goes blank. Each one is counted into the map
 * pixel holding its centre; the caller paints non-empty cells as dots, darker
 * where more shapes land. Returns a w*h row-major count grid.
 */
export function dustGrid(
  items: Iterable<DrawItem>,
  m: MinimapMapping,
  w: number,
  h: number,
): Uint16Array {
  const gw = Math.max(1, Math.floor(w));
  const gh = Math.max(1, Math.floor(h));
  const grid = new Uint16Array(gw * gh);
  for (const it of items) {
    const p = worldToMinimap(m, { x: it.bounds.x + it.bounds.w / 2, y: it.bounds.y + it.bounds.h / 2 });
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= gw || y >= gh) continue;
    const i = y * gw + x;
    const n = grid[i] ?? 0;
    if (n < 0xffff) grid[i] = n + 1;
  }
  return grid;
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

export interface MinimapOptions {
  /** CSS px. Default 200 x 140. */
  width?: number;
  height?: number;
  /** 'absolute' (default) pins bottom-right of the host; 'static' leaves placement to the caller. */
  placement?: 'absolute' | 'static';
  className?: string;
}

export interface MinimapHandle {
  readonly el: HTMLElement;
  /** Force a redraw now (ignores the throttle). */
  refresh(): void;
  destroy(): void;
}

const boundsCache = new WeakMap<Shape, Rect>();

function cachedBounds(s: Shape): Rect {
  let b = boundsCache.get(s);
  if (!b) {
    b = shapeBounds(s);
    boundsCache.set(s, b);
  }
  return b;
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const r = Math.max(a.x + a.w, b.x + b.w);
  const bt = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: r - x, h: bt - y };
}

export function mountMinimap(host: HTMLElement, editor: Editor, opts: MinimapOptions = {}): MinimapHandle {
  const doc = host.ownerDocument;
  const win: Window = doc.defaultView ?? window;
  const G = win as Window & typeof globalThis;
  const W = opts.width ?? 200;
  const H = opts.height ?? 140;
  const store = editor.store;

  const root = doc.createElement('div');
  root.className =
    'minimap' + (opts.placement === 'static' ? ' is-static' : '') + (opts.className ? ' ' + opts.className : '');
  root.style.width = W + 'px';
  root.style.height = H + 'px';
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Minimap');

  const canvas = doc.createElement('canvas');
  canvas.className = 'mm-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  const indicator = doc.createElement('div');
  indicator.className = 'mm-viewport';
  indicator.tabIndex = 0;
  indicator.setAttribute('role', 'group');
  indicator.setAttribute('aria-label', 'Viewport. Arrow keys pan the board.');
  root.append(canvas, indicator);
  host.append(root);

  const viewport = (): Rect => viewportWorldRect(editor.camera, editor.vw || 1, editor.vh || 1);

  let dead = false;
  let mapping: MinimapMapping = fitMinimap(null, viewport(), W, H);
  let seenVersion = -1;
  let seenPage = '';
  let drawTimer: ReturnType<typeof setTimeout> | null = null;
  let lastDraw = -Infinity;
  let lastCost = 0;
  let frame: number | null = null;
  let frameIsTimeout = false;
  let selected: ReadonlySet<string> = new Set();

  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  // -- indicator ---------------------------------------------------------

  function updateIndicator(): void {
    frame = null;
    if (dead) return;
    const ind = clampIndicator(rectToMinimap(mapping, viewport()), W, H);
    indicator.style.transform = `translate(${ind.x}px, ${ind.y}px)`;
    indicator.style.width = ind.w + 'px';
    indicator.style.height = ind.h + 'px';
    indicator.classList.toggle('is-offscreen', ind.offscreen);
  }

  function scheduleIndicator(): void {
    if (dead || frame !== null) return;
    if (typeof win.requestAnimationFrame === 'function') {
      frameIsTimeout = false;
      frame = win.requestAnimationFrame(updateIndicator);
    } else {
      frameIsTimeout = true;
      frame = setTimeout(updateIndicator, 16) as unknown as number;
    }
  }

  // -- picture -----------------------------------------------------------

  function colours(): { fill: string; frame: string; sel: string } {
    const cs = win.getComputedStyle(root);
    const get = (name: string, fallback: string): string => cs.getPropertyValue(name).trim() || fallback;
    return {
      fill: get('--ui-text-muted', '#70707b'),
      frame: get('--ui-border-strong', '#c2c2c8'),
      sel: get('--ui-selection', '#2f6fed'),
    };
  }

  function draw(): void {
    drawTimer = null;
    if (dead) return;
    const t0 = now();
    seenVersion = store.version;
    seenPage = store.pageId;

    const items: DrawItem[] = [];
    let content: Rect | null = null;
    for (const s of Object.values(store.page.shapes)) {
      if (s.hidden) continue;
      const b = cachedBounds(s);
      content = content === null ? b : union(content, b);
      items.push({ id: s.id, bounds: b, frame: s.type === 'frame' });
    }
    mapping = fitMinimap(content, viewport(), W, H);

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (ctx) {
      const dpr = Math.max(1, win.devicePixelRatio || 1);
      const pw = Math.round(W * dpr);
      const ph = Math.round(H * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const c = colours();
      const list = pickDrawList(items, mapping.scale);
      // Everything not drawn as a rect becomes a density dot.
      if (list.length < items.length) {
        const kept = new Set(list);
        const grid = dustGrid(
          items.filter((it) => !kept.has(it)),
          mapping,
          W,
          H,
        );
        const gw = Math.max(1, Math.floor(W));
        ctx.fillStyle = c.fill;
        for (let i = 0; i < grid.length; i++) {
          const n = grid[i] ?? 0;
          if (n === 0) continue;
          ctx.globalAlpha = Math.min(0.9, 0.35 + n * 0.08);
          ctx.fillRect(i % gw, Math.floor(i / gw), 1, 1);
        }
      }
      for (const it of list) {
        const r = rectToMinimap(mapping, it.bounds);
        // At least 1px so thin lines survive.
        const rw = Math.max(r.w, 1);
        const rh = Math.max(r.h, 1);
        if (it.frame) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = c.frame;
          ctx.lineWidth = 1;
          ctx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(rw - 1, 0), Math.max(rh - 1, 0));
        } else {
          ctx.globalAlpha = 0.55;
          ctx.fillStyle = c.fill;
          ctx.fillRect(r.x, r.y, rw, rh);
        }
      }
      // Selected shapes on top, whatever their size order.
      if (selected.size > 0) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = c.sel;
        for (const it of list) {
          if (!selected.has(it.id) || it.frame) continue;
          const r = rectToMinimap(mapping, it.bounds);
          ctx.fillRect(r.x, r.y, Math.max(r.w, 2), Math.max(r.h, 2));
        }
      }
      ctx.globalAlpha = 1;
    }
    lastCost = now() - t0;
    lastDraw = now();
    updateIndicator();
  }

  function requestDraw(): void {
    if (dead || drawTimer !== null) return;
    const interval = Math.max(MINIMAP_MIN_INTERVAL_MS, lastCost * MINIMAP_COST_FACTOR);
    const wait = Math.max(0, lastDraw + interval - now());
    drawTimer = setTimeout(draw, wait);
  }

  // -- subscriptions -----------------------------------------------------

  const unsubStore = store.subscribe(() => {
    if (dead) return;
    if (store.version !== seenVersion || store.pageId !== seenPage) requestDraw();
    scheduleIndicator();
  });
  const unsubSel = editor.selection.subscribe(() => {
    if (dead) return;
    selected = new Set(editor.selection.ids);
    requestDraw();
  });

  let resizeObs: ResizeObserver | null = null;
  if (typeof G.ResizeObserver === 'function') {
    resizeObs = new G.ResizeObserver(() => scheduleIndicator());
    resizeObs.observe(host);
  }
  let themeObs: MutationObserver | null = null;
  if (typeof G.MutationObserver === 'function') {
    themeObs = new G.MutationObserver(() => requestDraw());
    themeObs.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-contrast'] });
  }
  const scheme = typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-color-scheme: dark)') : null;
  const onScheme = (): void => requestDraw();
  scheme?.addEventListener?.('change', onScheme);

  // -- pointer -----------------------------------------------------------

  let dragging: { id: number; grab: Vec } | null = null;

  const local = (e: PointerEvent): Vec => {
    const r = root.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  // The minimap lives inside the canvas host; pointer events must not bubble
  // to the tools listening there.
  const stop = (e: Event): void => e.stopPropagation();

  const onDown = (e: PointerEvent): void => {
    e.stopPropagation();
    if (e.button !== 0) return;
    const p = local(e);
    const vp = rectToMinimap(mapping, viewport());
    const inside = p.x >= vp.x && p.x <= vp.x + vp.w && p.y >= vp.y && p.y <= vp.y + vp.h;
    const grab = inside ? { x: p.x - (vp.x + vp.w / 2), y: p.y - (vp.y + vp.h / 2) } : { x: 0, y: 0 };
    dragging = { id: e.pointerId, grab };
    try {
      root.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointer ids */
    }
    root.classList.add('is-dragging');
    editor.setCamera(dragCamera(editor.camera, mapping, p, grab));
    e.preventDefault();
  };
  const onMove = (e: PointerEvent): void => {
    e.stopPropagation();
    if (!dragging || e.pointerId !== dragging.id) return;
    editor.setCamera(dragCamera(editor.camera, mapping, local(e), dragging.grab));
  };
  const onUp = (e: PointerEvent): void => {
    e.stopPropagation();
    if (!dragging || e.pointerId !== dragging.id) return;
    try {
      root.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    dragging = null;
    root.classList.remove('is-dragging');
  };
  // Mouse-down would otherwise focus the indicator and pull focus off the canvas.
  const onMouseDown = (e: MouseEvent): void => e.preventDefault();

  const onKey = (e: KeyboardEvent): void => {
    const step = e.shiftKey ? 0.5 : 0.1;
    const vp = viewport();
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -vp.w * step;
    else if (e.key === 'ArrowRight') dx = vp.w * step;
    else if (e.key === 'ArrowUp') dy = -vp.h * step;
    else if (e.key === 'ArrowDown') dy = vp.h * step;
    else return;
    e.preventDefault();
    e.stopPropagation();
    editor.setCamera({ ...editor.camera, cx: editor.camera.cx + dx, cy: editor.camera.cy + dy });
  };

  root.addEventListener('pointerdown', onDown);
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerup', onUp);
  root.addEventListener('pointercancel', onUp);
  root.addEventListener('mousedown', onMouseDown);
  root.addEventListener('wheel', stop);
  root.addEventListener('dblclick', stop);
  root.addEventListener('contextmenu', stop);
  indicator.addEventListener('keydown', onKey);

  selected = new Set(editor.selection.ids);
  draw();

  return {
    el: root,
    refresh() {
      if (dead) return;
      if (drawTimer !== null) clearTimeout(drawTimer);
      draw();
    },
    destroy() {
      if (dead) return;
      dead = true;
      unsubStore();
      unsubSel();
      resizeObs?.disconnect();
      themeObs?.disconnect();
      scheme?.removeEventListener?.('change', onScheme);
      if (drawTimer !== null) clearTimeout(drawTimer);
      if (frame !== null) {
        if (frameIsTimeout) clearTimeout(frame);
        else win.cancelAnimationFrame(frame);
      }
      root.removeEventListener('pointerdown', onDown);
      root.removeEventListener('pointermove', onMove);
      root.removeEventListener('pointerup', onUp);
      root.removeEventListener('pointercancel', onUp);
      root.removeEventListener('mousedown', onMouseDown);
      root.removeEventListener('wheel', stop);
      root.removeEventListener('dblclick', stop);
      root.removeEventListener('contextmenu', stop);
      indicator.removeEventListener('keydown', onKey);
      root.remove();
    },
  };
}
