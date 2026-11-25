/**
 * Tool contract and input routing.
 *
 * FROZEN interface. Owned by the `select` agent in Wave 2, but every tool in
 * tools/ implements `Tool`, so treat this file as a contract.
 *
 * Input rules that matter for feel and for performance:
 *  - Pointer events are coalesced into one rAF tick. onPointerMove is called at
 *    most once per frame with the latest position; pen tools that need full
 *    fidelity read `raw` (getCoalescedEvents output) instead.
 *  - A tool owns the gesture between onPointerDown and onPointerUp. The manager
 *    will not switch tools mid-gesture.
 *  - Tools mutate only through store.transact(); they never touch shapes directly.
 */

import type { Pointer, ToolId, Vec } from '@/core/types';
import type { Painter } from '@/render/backends/types';
import type { ViewState } from '@/core/types';
import type { Editor } from '@/editor';
import { panByScreen, screenToWorld, zoomAt } from '@/core/camera';

export interface Tool {
  readonly id: ToolId;
  /** Cursor while this tool is active and idle. */
  readonly cursor: string;
  /** When true, the tool reverts to select after one completed gesture. */
  readonly oneShot: boolean;

  onEnter?(editor: Editor): void;
  onExit?(editor: Editor): void;

  onPointerDown?(editor: Editor, p: Pointer): void;
  /** `raw` holds every coalesced sample since the last frame, oldest first. */
  onPointerMove?(editor: Editor, p: Pointer, raw: readonly Pointer[]): void;
  onPointerUp?(editor: Editor, p: Pointer): void;
  onDoubleClick?(editor: Editor, p: Pointer): void;
  onWheel?(editor: Editor, p: Pointer, dx: number, dy: number, zoom: boolean): boolean;

  /** Return true to consume the key. */
  onKeyDown?(editor: Editor, e: KeyboardEvent): boolean;
  onKeyUp?(editor: Editor, e: KeyboardEvent): boolean;

  /** Cancel the in-flight gesture (Escape, focus loss, tool switch). */
  onCancel?(editor: Editor): void;

  /** Draw tool-specific overlay (marquee, guides, laser trail, preview). */
  drawOverlay?(editor: Editor, p: Painter, view: ViewState): void;
}

export interface ToolManager {
  readonly current: Tool;
  readonly currentId: ToolId;
  /** The tool to return to after a one-shot (always 'select' today). */
  readonly fallback: ToolId;

  register(tool: Tool): void;
  setTool(id: ToolId): void;
  /** Temporarily force a tool while a key is held (space -> hand). */
  pushTemporary(id: ToolId): void;
  popTemporary(): void;

  /** Attach listeners to the canvas host. */
  attach(host: HTMLElement): void;
  detach(): void;

  /** Last known pointer, in both spaces. Null before the first move. */
  readonly pointer: Pointer | null;
  /** True between pointer-down and pointer-up/cancel of a tool gesture. */
  readonly gesturing: boolean;
  /** Screen CSS px -> world, via the live camera. */
  toWorld(screen: Vec): Vec;

  subscribe(fn: (id: ToolId) => void): () => void;
}

const NULL_TOOL: Tool = { id: 'select', cursor: 'default', oneShot: false };

function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

export function createToolManager(editor: Editor): ToolManager {
  const tools = new Map<ToolId, Tool>();
  const listeners = new Set<(id: ToolId) => void>();
  const fallback: ToolId = 'select';

  let currentId: ToolId = 'select';
  let host: HTMLElement | null = null;
  let lastPointer: Pointer | null = null;

  // Gesture ownership: between down and up, setTool is deferred.
  let gesturing = false;
  let gestureTool: Tool | null = null;
  let gesturePointerId = -1;
  let gestureTemporary = false; // middle-button pan: pop when the gesture ends
  let pendingTool: ToolId | null = null;

  const tempStack: ToolId[] = [];
  let spaceDown = false;

  // rAF coalescing
  let rafId = 0;
  let pendingEvent: PointerEvent | null = null;
  let pendingRaw: PointerEvent[] = [];

  const getTool = (): Tool => tools.get(currentId) ?? NULL_TOOL;

  function applyCursor(): void {
    if (host) host.style.cursor = getTool().cursor;
  }

  function switchTool(id: ToolId): void {
    if (id === currentId || !tools.has(id)) return;
    getTool().onExit?.(editor);
    currentId = id;
    getTool().onEnter?.(editor);
    applyCursor();
    for (const fn of Array.from(listeners)) fn(id);
  }

  function setTool(id: ToolId): void {
    if (gesturing) {
      pendingTool = id;
      return;
    }
    pendingTool = null;
    switchTool(id);
  }

  function pushTemporary(id: ToolId): void {
    tempStack.push(pendingTool ?? currentId);
    setTool(id);
  }

  function popTemporary(): void {
    const prev = tempStack.pop();
    if (prev !== undefined) setTool(prev);
  }

  function endGesture(): void {
    gesturing = false;
    gestureTool = null;
    gesturePointerId = -1;
    if (gestureTemporary) {
      gestureTemporary = false;
      popTemporary();
    }
    if (pendingTool !== null) {
      const next = pendingTool;
      pendingTool = null;
      switchTool(next);
    }
  }

  function toPointer(e: PointerEvent | MouseEvent, rect: DOMRect): Pointer {
    const screen = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    const pe = e as PointerEvent;
    const isPointer = typeof pe.pointerType === 'string';
    const type = isPointer && (pe.pointerType === 'pen' || pe.pointerType === 'touch') ? pe.pointerType : 'mouse';
    return {
      world: screenToWorld(editor.camera, editor.vw, editor.vh, screen),
      screen,
      pressure: isPointer && pe.pressure > 0 ? pe.pressure : 0.5,
      tiltX: isPointer ? pe.tiltX || 0 : 0,
      tiltY: isPointer ? pe.tiltY || 0 : 0,
      type,
      buttons: e.buttons,
      shift: e.shiftKey,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      meta: e.metaKey,
    };
  }

  const rectNow = (): DOMRect => (host as HTMLElement).getBoundingClientRect();

  /** Deliver the coalesced move, if any. Safe to call synchronously. */
  function flushMove(): void {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    const ev = pendingEvent;
    const samples = pendingRaw;
    pendingEvent = null;
    pendingRaw = [];
    if (!ev || !host) return;
    const rect = rectNow();
    const p = toPointer(ev, rect);
    const raw = samples.length > 1 ? samples.map((s) => toPointer(s, rect)) : [p];
    lastPointer = p;
    (gestureTool ?? getTool()).onPointerMove?.(editor, p, raw);
  }

  function onPointerMove(e: PointerEvent): void {
    if (gesturing && e.pointerId !== gesturePointerId) return;
    pendingEvent = e;
    const co = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    if (co.length > 0) for (const c of co) pendingRaw.push(c);
    else pendingRaw.push(e);
    if (!rafId) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        flushMove();
      });
    }
  }

  function onPointerDown(e: PointerEvent): void {
    if (!host || gesturing) return;
    if (e.button !== 0 && e.button !== 1) return;
    flushMove();
    if (e.button === 1) {
      // Middle button pans with the hand tool for the duration of the drag.
      e.preventDefault();
      pushTemporary('hand');
      gestureTemporary = true;
    }
    const tool = getTool();
    const p = toPointer(e, rectNow());
    lastPointer = p;
    gesturing = true;
    gestureTool = tool;
    gesturePointerId = e.pointerId;
    try {
      host.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events have no active pointer */
    }
    tool.onPointerDown?.(editor, p);
    // Re-apply: some tools expose `cursor` as a getter that changes with
    // gesture state (hand shows 'grab' idle and 'grabbing' while down), and
    // applying it only on tool switch means that never shows.
    applyCursor();
  }

  function onPointerUp(e: PointerEvent): void {
    if (!gesturing || e.pointerId !== gesturePointerId || !host) return;
    flushMove();
    const tool = gestureTool ?? getTool();
    const p = toPointer(e, rectNow());
    lastPointer = p;
    tool.onPointerUp?.(editor, p);
    try {
      host.releasePointerCapture(e.pointerId);
    } catch {
      /* not captured */
    }
    const wasTemporary = gestureTemporary;
    endGesture();
    applyCursor();
    if (!wasTemporary && tempStack.length === 0 && tool.oneShot && currentId === tool.id && currentId !== fallback) {
      setTool(fallback);
    }
  }

  function cancelGesture(): void {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    pendingEvent = null;
    pendingRaw = [];
    const tool = gestureTool ?? getTool();
    tool.onCancel?.(editor);
    if (gesturing) {
      try {
        host?.releasePointerCapture(gesturePointerId);
      } catch {
        /* not captured */
      }
      endGesture();
    }
  }

  function onPointerCancel(e: PointerEvent): void {
    if (gesturing && e.pointerId === gesturePointerId) cancelGesture();
  }

  function onWheel(e: WheelEvent): void {
    if (!host) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? editor.vh : 1;
    const dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    const zoom = e.ctrlKey || e.metaKey;
    const p = toPointer(e, rectNow());
    e.preventDefault();
    const tool = gestureTool ?? getTool();
    if (tool.onWheel?.(editor, p, dx, dy, zoom)) return;
    // Default: pinch / ctrl-wheel zooms about the cursor, plain wheel pans.
    const cam = editor.camera;
    if (zoom) {
      editor.setCamera(zoomAt(cam, editor.vw, editor.vh, p.screen, Math.exp(-dy * 0.01)));
    } else {
      editor.setCamera(panByScreen(cam, editor.vw, editor.vh, -dx, -dy));
    }
  }

  function onDblClick(e: MouseEvent): void {
    if (!host || gesturing) return;
    getTool().onDoubleClick?.(editor, toPointer(e, rectNow()));
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (isEditableTarget(e.target)) return;
    if (e.key === 'Escape') {
      // Claim Escape only when it actually cancelled something, so a stroke
      // in progress is abandoned without ALSO diving out of a frame or
      // closing whatever the command keymap would close.
      if (gesturing) {
        cancelGesture();
        e.preventDefault();
        return;
      }
      if (getTool().onKeyDown?.(editor, e)) {
        e.preventDefault();
        return;
      }
      // Tools that only implement onCancel (a half-placed click-click
      // arrow, say) still hear about it, as before.
      cancelGesture();
      return;
    }
    if (getTool().onKeyDown?.(editor, e)) {
      e.preventDefault();
      return;
    }
    if (e.code === 'Space' && !e.repeat && !spaceDown && !e.ctrlKey && !e.metaKey && !e.altKey) {
      spaceDown = true;
      e.preventDefault();
      pushTemporary('hand');
    }
  }

  function onKeyUp(e: KeyboardEvent): void {
    if (e.code === 'Space' && spaceDown) {
      spaceDown = false;
      popTemporary();
      return;
    }
    if (isEditableTarget(e.target)) return;
    if (getTool().onKeyUp?.(editor, e)) e.preventDefault();
  }

  function onBlur(): void {
    if (gesturing) cancelGesture();
    if (spaceDown) {
      spaceDown = false;
      popTemporary();
    }
  }

  const mgr: ToolManager = {
    get current() {
      return getTool();
    },
    get currentId() {
      return currentId;
    },
    fallback,
    get pointer() {
      return lastPointer;
    },
    get gesturing() {
      return gesturing;
    },
    register(tool) {
      tools.set(tool.id, tool);
      if (tool.id === currentId && host) {
        tool.onEnter?.(editor);
        applyCursor();
      }
    },
    setTool,
    pushTemporary,
    popTemporary,
    attach(h) {
      if (host) mgr.detach();
      host = h;
      h.addEventListener('pointerdown', onPointerDown);
      h.addEventListener('pointermove', onPointerMove);
      h.addEventListener('pointerup', onPointerUp);
      h.addEventListener('pointercancel', onPointerCancel);
      h.addEventListener('wheel', onWheel, { passive: false });
      h.addEventListener('dblclick', onDblClick);
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onBlur);
      getTool().onEnter?.(editor);
      applyCursor();
    },
    detach() {
      const h = host;
      if (!h) return;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      pendingEvent = null;
      pendingRaw = [];
      h.removeEventListener('pointerdown', onPointerDown);
      h.removeEventListener('pointermove', onPointerMove);
      h.removeEventListener('pointerup', onPointerUp);
      h.removeEventListener('pointercancel', onPointerCancel);
      h.removeEventListener('wheel', onWheel);
      h.removeEventListener('dblclick', onDblClick);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      host = null;
      gesturing = false;
      gestureTool = null;
    },
    toWorld(screen) {
      return screenToWorld(editor.camera, editor.vw, editor.vh, screen);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  return mgr;
}
