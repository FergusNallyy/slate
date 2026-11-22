/**
 * Presentation mode — walk a page's frames one at a time, as slides.
 *
 * Two layers, kept separate:
 *  - Pure logic (exported, unit-tested): slide order, index clamping, the
 *    camera that frames a slide, and the key-to-action map.
 *  - mountPresentation(): builds a small chrome bar ONCE inside the canvas
 *    host and drives the camera between slides. Nothing runs on import.
 *
 * Document safety. Presenting must not write the document. Slides are
 * reached by moving the camera with `editor.setCamera` (an ephemeral store
 * transaction, never recorded by history, never bumps `store.version`) and
 * restoring the captured camera on exit. It never calls diveInto/popLevel,
 * which persist `innerCamera` into the frame, and never touches selection or
 * the camera history. Input to the canvas is swallowed while presenting, so a
 * stray key or drag cannot edit the board.
 *
 * Opt-in. A host mounts once and starts/stops explicitly:
 *   const present = mountPresentation(editor, editor.host, { onChange });
 *   present.start();   present.stop();   present.destroy();
 */

import type { Camera, Doc, Shape, ShapeId } from '@/core/types';
import type { Editor } from '@/editor';
import { cameraForBounds, flyTo, shapeBounds } from '@/core/navigation';
import './presentation.css';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface PresentationState {
  readonly active: boolean;
  /** 0-based index of the current slide; -1 while inactive. */
  readonly index: number;
  /** Number of slides; 0 while inactive. */
  readonly count: number;
  /** The frame currently shown, or null while inactive. */
  readonly frame: ShapeId | null;
}

export interface PresentationOptions {
  /**
   * Slide ordering. Defaults to `slideOrder`. Supply a function here to
   * honour a user-chosen order later without changing this module.
   */
  order?: (shapes: Readonly<Record<ShapeId, Shape>>) => readonly ShapeId[];
  /** Fires on every state change. The host hides its editing chrome here. */
  onChange?: (state: PresentationState) => void;
  /** Milliseconds of pointer stillness before the controls fade. */
  idleMs?: number;
  /** Overrides prefers-reduced-motion detection (useful in tests). */
  reducedMotion?: boolean;
}

export interface PresentationHandle {
  /** Current state. A fresh snapshot on every read. */
  readonly state: PresentationState;
  /** Slides in presentation order, computed without starting anything. */
  slides(): ShapeId[];
  /**
   * Enter presentation. Returns false, with a toast, when the page has no
   * frames: a blank screen would be worse than an explanation.
   */
  start(opts?: { fromFrame?: ShapeId }): boolean;
  /**
   * Leave presentation. By default flies back to the view held on entry.
   * `restore: false` leaves the camera where it is.
   */
  stop(opts?: { restore?: boolean; animate?: boolean }): void;
  next(): void;
  prev(): void;
  first(): void;
  last(): void;
  goTo(index: number): void;
  subscribe(fn: (state: PresentationState) => void): () => void;
  /** Removes every listener and the DOM. Safe to call more than once. */
  destroy(): void;
}

// ---------------------------------------------------------------------------
// Pure logic
// ---------------------------------------------------------------------------

export type PresentationAction = 'next' | 'prev' | 'first' | 'last' | 'exit';

/** Maps a keydown `key` to a presentation action, or null if unrelated. */
export function presentationKeyAction(key: string, shift = false): PresentationAction | null {
  switch (key) {
    case 'ArrowRight':
    case 'PageDown':
      return 'next';
    case 'ArrowLeft':
    case 'PageUp':
      return 'prev';
    case ' ':
    case 'Spacebar':
      return shift ? 'prev' : 'next';
    case 'Home':
      return 'first';
    case 'End':
      return 'last';
    case 'Escape':
    case 'Esc':
      return 'exit';
    default:
      return null;
  }
}

/**
 * Clamp a slide index into [0, count - 1]. Returns -1 when there are no
 * slides, so callers can tell "nothing to show" apart from "slide 0".
 */
export function clampSlide(index: number, count: number): number {
  if (count <= 0) return -1;
  if (!Number.isFinite(index)) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), count - 1);
}

/** The camera that frames one slide in a viewport of `vw` x `vh` CSS px. */
export function slideCamera(frame: Shape, vw: number, vh: number): Camera {
  return cameraForBounds(shapeBounds(frame), vw, vh);
}

/** The shape, then its ancestors, nearest first. Tolerates dangling parents. */
function chainOf(shape: Shape, shapes: Readonly<Record<ShapeId, Shape>>): Shape[] {
  const chain: Shape[] = [];
  const seen = new Set<ShapeId>();
  let cur: Shape | undefined = shape;
  while (cur !== undefined && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parent === null ? undefined : shapes[cur.parent];
  }
  return chain;
}

/** Lexicographic compare of root-first index paths. */
function comparePaths(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a[i] as string;
    const y = b[i] as string;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/**
 * Frames on a page, in slide order.
 *
 * Default order is z-order: the fractional index, read root-first through the
 * parent chain, so a frame nested inside another sits right after its parent
 * and before the parent's later siblings. That matches the layers panel, which
 * is how users control order. Frames that are hidden, or sit inside a hidden
 * ancestor, are skipped. Ties fall back to id so the result is deterministic.
 *
 * `override` lists ids to place first, in the order given. Any frames it does
 * not name follow in z-order, so a partial override is always safe.
 */
export function slideOrder(shapes: Readonly<Record<ShapeId, Shape>>, override?: readonly ShapeId[]): ShapeId[] {
  const entries: Array<{ id: ShapeId; path: string[] }> = [];
  for (const shape of Object.values(shapes)) {
    if (shape.type !== 'frame') continue;
    const chain = chainOf(shape, shapes);
    if (chain.some((s) => s.hidden)) continue;
    entries.push({ id: shape.id, path: chain.map((s) => s.index).reverse() });
  }
  entries.sort((a, b) => comparePaths(a.path, b.path) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const known = new Set(entries.map((e) => e.id));
  const placed = new Set<ShapeId>();
  const out: ShapeId[] = [];
  for (const id of override ?? []) {
    if (known.has(id) && !placed.has(id)) {
      placed.add(id);
      out.push(id);
    }
  }
  for (const e of entries) {
    if (!placed.has(e.id)) {
      placed.add(e.id);
      out.push(e.id);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

const HOST_BLOCKED = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'wheel', 'dblclick'] as const;
const HOST_OPTS: AddEventListenerOptions = { capture: true, passive: false };

function isEditable(el: HTMLElement): boolean {
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

function prefersReducedMotion(win: Window): boolean {
  try {
    return win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  } catch {
    return false;
  }
}

function makeButton(doc: Document, className: string, glyph: string, label: string): HTMLButtonElement {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = glyph;
  b.setAttribute('aria-label', label);
  b.title = label;
  // Keyboard-driven: keep focus off the buttons so Space and Enter always
  // reach the presentation's own handler instead of re-clicking a button.
  b.tabIndex = -1;
  return b;
}

export function mountPresentation(
  editor: Editor,
  host: HTMLElement,
  opts: PresentationOptions = {}
): PresentationHandle {
  const doc = host.ownerDocument;
  const win: Window = doc.defaultView ?? window;
  const store = editor.store;
  const idleMs = opts.idleMs ?? 2500;
  const reducedMotion = opts.reducedMotion ?? prefersReducedMotion(win);
  const orderOf = opts.order ?? ((shapes: Readonly<Record<ShapeId, Shape>>) => slideOrder(shapes));

  // -- DOM: built once -----------------------------------------------------
  const root = doc.createElement('div');
  root.className = 'presentation';
  root.hidden = true;
  root.tabIndex = -1;
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Presentation controls');

  const prevBtn = makeButton(doc, 'presentation-btn presentation-prev', '‹', 'Previous slide');
  const counter = doc.createElement('span');
  counter.className = 'presentation-counter';
  counter.setAttribute('aria-live', 'polite');
  const nextBtn = makeButton(doc, 'presentation-btn presentation-next', '›', 'Next slide');
  const exitBtn = makeButton(doc, 'presentation-btn presentation-exit', '✕', 'Exit presentation (Esc)');
  root.append(prevBtn, counter, nextBtn, exitBtn);
  host.appendChild(root);

  // -- state ---------------------------------------------------------------
  let active = false;
  let disposed = false;
  let index = -1;
  let slides: ShapeId[] = [];
  let currentId: ShapeId | null = null;
  let docRef: Doc | null = null;
  let pageId = '';
  let lastVersion = -1;
  let savedCamera: Camera | null = null;
  let savedFocus: HTMLElement | null = null;
  let cancelFly: (() => void) | null = null;
  let idleTimer: number | null = null;
  let refitTimer: number | null = null;
  const listeners = new Set<(s: PresentationState) => void>();

  const snapshot = (): PresentationState => ({
    active,
    index: active ? index : -1,
    count: active ? slides.length : 0,
    frame: active ? currentId : null,
  });

  function render(): void {
    const count = slides.length;
    counter.textContent = active && count > 0 ? `${index + 1} / ${count}` : '';
    prevBtn.disabled = !active || index <= 0;
    nextBtn.disabled = !active || index >= count - 1;
    const s = snapshot();
    opts.onChange?.(s);
    for (const fn of Array.from(listeners)) fn(s);
  }

  // -- camera ----------------------------------------------------------------
  function cancelFlight(): void {
    cancelFly?.();
    cancelFly = null;
  }

  function moveTo(target: Camera, animate: boolean): void {
    cancelFlight();
    if (!animate) {
      editor.setCamera(target);
      return;
    }
    cancelFly = flyTo(editor.camera, target, {
      reducedMotion,
      onFrame: (cam) => editor.setCamera(cam),
      onDone: () => {
        cancelFly = null;
      },
    });
  }

  function showSlide(i: number, animate: boolean): void {
    const idx = clampSlide(i, slides.length);
    if (idx < 0) return;
    index = idx;
    currentId = slides[idx] ?? null;
    const frame = currentId === null ? undefined : store.get(currentId);
    if (frame !== undefined && frame.type === 'frame') {
      moveTo(slideCamera(frame, editor.vw, editor.vh), animate);
    }
    render();
  }

  function goTo(i: number): void {
    if (!active) return;
    const idx = clampSlide(i, slides.length);
    if (idx < 0 || idx === index) return;
    showSlide(idx, true);
  }

  /** Re-fit the current slide to the viewport, without animating. */
  function refit(): void {
    if (!active || currentId === null) return;
    const frame = store.get(currentId);
    if (frame === undefined || frame.type !== 'frame') return;
    cancelFlight();
    editor.setCamera(slideCamera(frame, editor.vw, editor.vh));
  }

  function scheduleRefit(): void {
    if (!active) return;
    if (refitTimer !== null) win.clearTimeout(refitTimer);
    refitTimer = win.setTimeout(() => {
      refitTimer = null;
      refit();
    }, 16);
  }

  // -- slides ----------------------------------------------------------------
  function currentOrder(): ShapeId[] {
    return orderOf(store.page.shapes).filter((id) => store.get(id)?.type === 'frame');
  }

  function refreshSlides(): void {
    slides = currentOrder();
  }

  // -- chrome idle -----------------------------------------------------------
  function clearIdle(): void {
    if (idleTimer !== null) win.clearTimeout(idleTimer);
    idleTimer = null;
  }

  function armIdle(): void {
    clearIdle();
    idleTimer = win.setTimeout(() => {
      idleTimer = null;
      root.classList.add('is-idle');
    }, idleMs);
  }

  // -- enter / exit ----------------------------------------------------------
  function start(o: { fromFrame?: ShapeId } = {}): boolean {
    if (disposed) return false;
    if (active) return true;
    refreshSlides();
    if (slides.length === 0) {
      editor.toast('No frames to present yet. Draw a frame to make a slide.');
      return false;
    }

    docRef = store.doc;
    pageId = store.pageId;
    lastVersion = store.version;
    savedCamera = { ...editor.camera };

    const focused = doc.activeElement as HTMLElement | null;
    savedFocus = focused !== null && focused !== doc.body ? focused : null;
    if (focused !== null && isEditable(focused)) focused.blur();

    active = true;
    root.hidden = false;
    root.classList.remove('is-idle');
    const from = o.fromFrame === undefined ? 0 : slides.indexOf(o.fromFrame);
    showSlide(from < 0 ? 0 : from, true);
    armIdle();
    root.focus({ preventScroll: true });
    return true;
  }

  function stop(o: { restore?: boolean; animate?: boolean } = {}): void {
    if (!active) return;
    const restore = o.restore !== false;
    const animate = o.animate !== false;
    const back = savedCamera;
    // Only restore onto the same board and page the view was captured from.
    const sameBoard = store.doc === docRef && store.pageId === pageId;

    active = false;
    cancelFlight();
    clearIdle();
    if (refitTimer !== null) win.clearTimeout(refitTimer);
    refitTimer = null;
    slides = [];
    index = -1;
    currentId = null;
    savedCamera = null;
    docRef = null;
    root.hidden = true;
    root.classList.remove('is-idle');

    if (restore && back !== null && sameBoard) moveTo(back, animate);

    const el = savedFocus;
    savedFocus = null;
    if (el !== null && el.isConnected) el.focus({ preventScroll: true });
    render();
  }

  function act(action: PresentationAction): void {
    switch (action) {
      case 'next':
        goTo(index + 1);
        break;
      case 'prev':
        goTo(index - 1);
        break;
      case 'first':
        goTo(0);
        break;
      case 'last':
        goTo(slides.length - 1);
        break;
      case 'exit':
        stop();
        break;
    }
  }

  // -- listeners (all recorded here so destroy() can remove them) -------------
  const onKeyDown = (e: KeyboardEvent): void => {
    if (!active) return;
    // Let browser and OS chords through (Cmd+Q, Ctrl+R); everything else
    // belongs to the presentation while it runs.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.stopImmediatePropagation();
    const action = presentationKeyAction(e.key, e.shiftKey);
    if (action !== null) {
      e.preventDefault();
      act(action);
    }
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    if (!active) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.stopImmediatePropagation();
  };

  const onActivity = (): void => {
    if (!active) return;
    root.classList.remove('is-idle');
    armIdle();
  };

  // Canvas input is swallowed while presenting. The host's pointer and wheel
  // handlers (the tool manager's) run in the bubble phase, so stopping the
  // event during capture on the host keeps them from ever seeing it. Our own
  // buttons still receive `click`, which is not in this list.
  const onHostInput = (e: Event): void => {
    if (!active) return;
    e.stopPropagation();
    if (e.type === 'mousedown' || e.type === 'wheel') e.preventDefault();
  };

  const onPrev = (): void => act('prev');
  const onNext = (): void => act('next');
  const onExit = (): void => act('exit');

  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('keyup', onKeyUp, true);
  win.addEventListener('pointermove', onActivity, true);
  for (const type of HOST_BLOCKED) host.addEventListener(type, onHostInput, HOST_OPTS);
  prevBtn.addEventListener('click', onPrev);
  nextBtn.addEventListener('click', onNext);
  exitBtn.addEventListener('click', onExit);

  // Re-fit on resize. ResizeObserver tracks the host itself, which also catches
  // sidebars changing its width; without it, fall back to the window.
  const hasRO = typeof ResizeObserver === 'function';
  const ro: ResizeObserver | null = hasRO ? new ResizeObserver(() => scheduleRefit()) : null;
  if (ro !== null) ro.observe(host);
  else win.addEventListener('resize', scheduleRefit);

  // A store transaction that moved the board under us: a frame deleted, a page
  // switched, or the document replaced. Camera moves do not bump `version`, so
  // the version check keeps our own camera flights from re-entering here.
  const onStoreChange = (): void => {
    if (!active) return;
    if (store.doc !== docRef || store.pageId !== pageId) {
      stop({ restore: false });
      editor.toast('Presentation ended because the board changed');
      return;
    }
    if (store.version === lastVersion) return;
    lastVersion = store.version;

    const prevIndex = index;
    const prevId = currentId;
    refreshSlides();
    if (slides.length === 0) {
      stop({ restore: true, animate: false });
      editor.toast('All the frames were removed, so the presentation ended');
      return;
    }
    const pos = prevId === null ? -1 : slides.indexOf(prevId);
    if (pos >= 0) {
      index = pos;
      render();
      return;
    }
    // The current frame was deleted. The one after it has slid into its
    // place, so show the same index; at the end, that means the previous one.
    showSlide(prevIndex, true);
  };
  const unsubscribe = store.subscribe(() => onStoreChange());

  // -- handle ----------------------------------------------------------------
  const handle: PresentationHandle = {
    get state() {
      return snapshot();
    },
    slides() {
      return currentOrder();
    },
    start,
    stop,
    next: () => goTo(index + 1),
    prev: () => goTo(index - 1),
    first: () => goTo(0),
    last: () => goTo(slides.length - 1),
    goTo,
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    destroy() {
      if (disposed) return;
      stop({ restore: true, animate: false });
      disposed = true;

      win.removeEventListener('keydown', onKeyDown, true);
      win.removeEventListener('keyup', onKeyUp, true);
      win.removeEventListener('pointermove', onActivity, true);
      for (const type of HOST_BLOCKED) host.removeEventListener(type, onHostInput, HOST_OPTS);
      prevBtn.removeEventListener('click', onPrev);
      nextBtn.removeEventListener('click', onNext);
      exitBtn.removeEventListener('click', onExit);
      if (ro !== null) ro.disconnect();
      else win.removeEventListener('resize', scheduleRefit);
      unsubscribe();

      cancelFlight();
      clearIdle();
      if (refitTimer !== null) win.clearTimeout(refitTimer);
      refitTimer = null;
      listeners.clear();
      root.remove();
    },
  };

  render();
  return handle;
}
