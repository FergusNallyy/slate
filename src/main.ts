/**
 * Bootstrap. Owned by the director — the integration point where each wave's
 * modules get wired together.
 *
 * Wave 2 target: a real whiteboard. Draw shapes and ink, select and transform
 * them, type text, place notes, erase — on an infinite canvas that stays exact
 * a billion units out, with Find-my-work / links / back-forward to navigate it.
 *
 * The toolbar here is temporary scaffolding: Wave 5's `chrome` agent owns the
 * real ui/toolbar.ts. It lives in this file so it cannot collide with that.
 */

import '@/styles/tokens.css';
import '@/styles/app.css';

import { createStore, createEmptyDoc } from '@/core/store';
import { createHistory } from '@/core/history';
import { createTheme } from '@/ui/theme';
import { createCanvas2DBackend } from '@/render/backends/canvas2d';
import { createRenderer, type Renderer } from '@/render/renderer';
import { createEditor } from '@/editor-impl';
import { createToolManager } from '@/tools/ToolManager';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { createCamera, scaleOf } from '@/core/camera';

import { createSelectTool } from '@/tools/select';
import { createHandTool } from '@/tools/hand';
import { createShapeTool } from '@/tools/shape';
import { createDrawTool } from '@/tools/draw';
import { createEraserTool } from '@/tools/eraser';
import { createTextTool } from '@/tools/text';
import { createNoteTool } from '@/tools/note';
import { createFrameTool } from '@/tools/frame';
import { createLaserTool } from '@/tools/laser';
import { createEyedropperTool } from '@/tools/eyedropper';
import { createMeasureTool } from '@/tools/measure';
import { createImageTool, attachImageInput } from '@/tools/image';
import { createArrowTool, installArrowSync } from '@/tools/arrow';
import { mountStylesPanel } from '@/ui/styles-panel';
import { getAssetStore } from '@/io/assets';
import { installLiveTidy, runTidy, TIDY_MENU } from '@/layout/live-tidy';
import { installLayoutSettleGuards } from '@/layout/animate';
import { createTauriBoardFs, createTauriAssetSink, isTauri } from '@/io/fs-tauri';
import { createBrowserBoardFs } from '@/io/fs-browser';
import { createAssetStore, setAssetStore } from '@/io/assets';
import { createAutosave, checkRecovery, describeRecovery, type Autosave, type SaveState } from '@/io/autosave';
import { queueThumbnail } from '@/io/thumbs';
import { mountLibrary } from '@/ui/library';
import type { BoardFs } from '@/io/fs';
import type { BoardId } from '@/core/types';
import { setImageProvider } from '@/render/shapes/image';

import type { Editor } from '@/editor';
import type { BackgroundStyle, GeoKind, ToolId } from '@/core/types';

const BG_CYCLE: BackgroundStyle['kind'][] = ['dots', 'grid', 'lines', 'iso', 'none'];

interface ToolButton {
  id: ToolId;
  label: string;
  key: string;
  title: string;
  geo?: GeoKind;
}

const TOOLBAR: ToolButton[] = [
  { id: 'select', label: '↖', key: 'v', title: 'Select (V)' },
  { id: 'hand', label: '✋', key: 'h', title: 'Pan (H, or hold Space)' },
  { id: 'draw', label: '✎', key: 'p', title: 'Pen (P)' },
  { id: 'highlighter', label: '▬', key: 'i', title: 'Highlighter (I)' },
  { id: 'eraser', label: '⌧', key: 'e', title: 'Eraser (E)' },
  { id: 'geo', label: '□', key: 'r', title: 'Rectangle (R)', geo: 'rect' },
  { id: 'geo', label: '○', key: 'o', title: 'Ellipse (O)', geo: 'ellipse' },
  { id: 'geo', label: '◇', key: 'd', title: 'Diamond (D)', geo: 'diamond' },
  { id: 'arrow', label: '↗', key: 'a', title: 'Arrow (A)' },
  { id: 'text', label: 'T', key: 't', title: 'Text (T)' },
  { id: 'note', label: '▤', key: 'n', title: 'Sticky note (N)' },
  { id: 'frame', label: '⬚', key: 'f', title: 'Frame (F)' },
  { id: 'image', label: '▩', key: 'u', title: 'Image (U)' },
  { id: 'laser', label: '•', key: 'l', title: 'Laser pointer (L)' },
  { id: 'measure', label: '↔', key: 'm', title: 'Measure (M)' },
  { id: 'eyedropper', label: '◑', key: 'c', title: 'Pick style (C)' },
];

function boot(): void {
  const app = document.getElementById('app');
  if (!app) throw new Error('#app missing');

  // Shape utils must be registered before the first frame, or the renderer
  // falls back to drawing plain outlined boxes.
  registerAllShapeUtils();

  const theme = createTheme(document.documentElement);
  const store = createStore(createEmptyDoc('Untitled'));
  const history = createHistory(store);

  const host = document.createElement('div');
  host.className = 'canvas-host';
  host.tabIndex = 0;
  app.appendChild(host);

  const backend = createCanvas2DBackend();
  const renderer = createRenderer({
    host,
    store,
    backend,
    resolve: theme.resolve,
    isDark: () => theme.effective === 'dark',
  });

  const toast = createToast(app);
  const editor = createEditor({ store, history, renderer, theme, host, onToast: toast.show });

  const tools = createToolManager(editor);
  editor.attachTools(tools);

  const shapeTool = createShapeTool();
  tools.register(createSelectTool());
  tools.register(createHandTool());
  tools.register(shapeTool);
  tools.register(createDrawTool('draw'));
  tools.register(createDrawTool('highlighter'));
  tools.register(createEraserTool('object'));
  tools.register(createTextTool());
  tools.register(createNoteTool());
  tools.register(createFrameTool());
  tools.register(createLaserTool());
  tools.register(createEyedropperTool());
  tools.register(createMeasureTool());
  tools.register(createImageTool());
  tools.register(createArrowTool('elbow'));
  tools.attach(host);
  tools.setTool('select');

  const fit = (): void => {
    const r = host.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      renderer.resize(r.width, r.height, window.devicePixelRatio || 1);
    }
  };
  new ResizeObserver(fit).observe(host);
  fit();

  theme.subscribe(() => renderer.invalidate('all'));
  store.subscribe(() => renderer.invalidate('all'));

  // Tools own the overlay; the manager routes drawOverlay through here.
  renderer.setOverlayPainter((p, view) => {
    tools.current.drawOverlay?.(editor, p, view);
  });
  tools.subscribe(() => renderer.invalidate('overlay'));

  // Arrows re-route themselves whenever a bound shape moves, resizes or
  // rotates — including through undo — so no tool has to remember to ask.
  installArrowSync(store);

  // Images: the shape util pulls decoded bitmaps through the asset store, and
  // the store tells us when an async decode lands so the frame can be redrawn.
  const assets = getAssetStore();
  setImageProvider((id, targetWidthPx) => assets.getBitmap(id, targetWidthPx));
  assets.subscribe(() => renderer.invalidate('static'));
  attachImageInput(editor, host);

  mountStylesPanel(editor, host);

  // Live tidy: opt-in per frame, re-tidies a frame's contents shortly after
  // you stop editing inside it. Off unless a frame sets liveTidy.
  installLiveTidy(editor);
  // A hidden tab freezes rAF, so a backgrounded animation would otherwise sit
  // unfinished with no undo entry for it.
  installLayoutSettleGuards(store);
  buildTidyMenu(app, editor);

  buildToolbar(app, editor, tools, shapeTool);
  buildNavBar(app, editor);
  const hud = createHud(app, renderer, store, editor);
  wireGlobalKeys(editor, tools, shapeTool, renderer, hud);

  store.setCamera(createCamera(0, 0, 1));
  renderer.start();

  // -- storage -------------------------------------------------------------
  // The desktop shell writes real files; a plain browser tab falls back to
  // IndexedDB so `npm run dev` works without Tauri.
  const fs = isTauri() ? createTauriBoardFs() : createBrowserBoardFs();
  if (isTauri()) setAssetStore(createAssetStore({ sink: createTauriAssetSink() }));

  const session = createBoardSession({ app, host, editor, fs, toast });
  void session.start();

  Object.assign(window as unknown as Record<string, unknown>, {
    slate: { store, history, renderer, theme, editor, tools, fs, session },
  });
}

// ---------------------------------------------------------------------------
// Board session — gallery, open, autosave, crash recovery.
// ---------------------------------------------------------------------------

interface SessionOpts {
  app: HTMLElement;
  host: HTMLElement;
  editor: Editor;
  fs: BoardFs;
  toast: { show(msg: string): void };
}

function createBoardSession(opts: SessionOpts) {
  const { app, host, editor, fs, toast } = opts;
  const { store } = editor;

  let autosave: Autosave | null = null;
  let gallery: { destroy(): void } | null = null;
  let currentBoard: BoardId | null = null;

  const overlay = document.createElement('div');
  overlay.className = 'library-overlay';
  overlay.hidden = true;
  app.appendChild(overlay);

  const status = document.createElement('div');
  status.className = 'save-status';
  status.setAttribute('role', 'status');
  app.appendChild(status);

  function showSaveState(state: SaveState): void {
    switch (state.status) {
      case 'saving':
        status.textContent = 'Saving…';
        status.dataset.tone = 'busy';
        break;
      case 'saved':
        status.textContent = 'Saved';
        status.dataset.tone = 'ok';
        break;
      case 'dirty':
        status.textContent = 'Unsaved changes';
        status.dataset.tone = 'busy';
        break;
      case 'error':
        // A failed save must be loud. Silently failing to save is the worst
        // thing this app could do.
        status.textContent =
          state.error.kind === 'conflict'
            ? 'Not saved — this board changed elsewhere'
            : `Not saved — ${state.error.message}`;
        status.dataset.tone = 'error';
        toast.show(status.textContent);
        break;
      default:
        status.textContent = '';
        status.dataset.tone = '';
    }
  }

  async function openBoard(id: BoardId): Promise<void> {
    // Flush the board we are leaving before touching the next one.
    if (autosave) {
      await autosave.flush().catch(() => undefined);
      autosave.dispose();
      autosave = null;
    }

    let doc = await fs.load(id);

    // Crash recovery: a journal newer than the saved file means the previous
    // session died with unsaved work.
    const meta = (await fs.list()).find((m) => m.id === id);
    const offer = await checkRecovery(fs, id, meta?.modifiedAt ?? 0);
    if (offer && window.confirm(describeRecovery(offer))) {
      doc = offer.doc;
      toast.show('Recovered unsaved changes');
    } else if (offer) {
      await fs.clearJournal(id).catch(() => undefined);
    }

    store.load(doc);
    currentBoard = id;
    document.title = `${doc.title} — Slate`;
    editor.zoomToFit();

    autosave = createAutosave({
      store,
      fs,
      // Never write mid-gesture: the document is in an intermediate state.
      isBusy: () => editor.tools.pointer !== null && document.querySelector('.canvas-host:active') !== null,
      onState: showSaveState,
    });

    overlay.hidden = true;
    host.focus();
    void queueThumbnail(fs, doc, { theme: editor.theme.effective });
  }

  async function showGallery(): Promise<void> {
    if (autosave) await autosave.flush().catch(() => undefined);
    overlay.hidden = false;
    gallery?.destroy();
    gallery = mountLibrary(overlay, fs, {
      onOpen: (id) => {
        void openBoard(id).catch((err) => toast.show(`Could not open that board: ${String(err?.message ?? err)}`));
      },
      onError: (err) => toast.show(String((err as Error)?.message ?? err)),
    });
  }

  return {
    async start(): Promise<void> {
      try {
        await fs.init();
      } catch (err) {
        toast.show(`Could not open the board library: ${String((err as Error)?.message ?? err)}`);
        return;
      }
      const boards = await fs.list().catch(() => []);
      if (boards.length === 0) {
        const meta = await fs.create('Untitled board').catch(() => null);
        if (meta) {
          await openBoard(meta.id);
          return;
        }
      }
      await showGallery();
    },
    showGallery,
    openBoard,
    get boardId() {
      return currentBoard;
    },
    flush: () => autosave?.flush() ?? Promise.resolve(),
    destroy() {
      autosave?.dispose();
      gallery?.destroy();
    },
  };
}

// ---------------------------------------------------------------------------
// Toolbar — temporary; Wave 5's chrome agent owns the real one.
// ---------------------------------------------------------------------------

function buildToolbar(
  app: HTMLElement,
  editor: Editor,
  tools: ReturnType<typeof createToolManager>,
  shapeTool: ReturnType<typeof createShapeTool>
): void {
  const bar = document.createElement('div');
  bar.className = 'toolbar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Tools');

  const buttons: { el: HTMLButtonElement; spec: ToolButton }[] = [];

  for (const spec of TOOLBAR) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tool-btn';
    b.textContent = spec.label;
    b.title = spec.title;
    b.setAttribute('aria-label', spec.title);
    b.addEventListener('click', () => {
      if (spec.geo) shapeTool.setKind(spec.geo);
      tools.setTool(spec.id);
      editor.host.focus();
    });
    bar.appendChild(b);
    buttons.push({ el: b, spec });
  }

  const sync = (): void => {
    for (const { el, spec } of buttons) {
      const active = tools.currentId === spec.id && (!spec.geo || shapeTool.kind === spec.geo);
      el.classList.toggle('is-active', active);
      el.setAttribute('aria-pressed', String(active));
    }
  };
  tools.subscribe(sync);
  sync();

  app.appendChild(bar);
}

// ---------------------------------------------------------------------------
// Nav bar — Back / Forward / Find my work.
// ---------------------------------------------------------------------------

function buildNavBar(app: HTMLElement, editor: Editor): void {
  const bar = document.createElement('div');
  bar.className = 'nav-bar';

  const mk = (label: string, title: string, onClick: () => void): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'nav-btn';
    b.textContent = label;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', onClick);
    bar.appendChild(b);
    return b;
  };

  const back = mk('←', 'Back (Alt+Left)', () => editor.goBack());
  const fwd = mk('→', 'Forward (Alt+Right)', () => editor.goForward());
  mk('Find my work', 'Fly to the nearest shapes (Home)', () => editor.findNearestWork());
  mk('Next cluster', 'Skip what is on screen (Shift+Home)', () =>
    editor.findNearestWork({ skipVisible: true })
  );
  mk('Fit', 'Zoom to fit everything (Shift+1)', () => editor.zoomToFit());

  const crumbs = document.createElement('span');
  crumbs.className = 'nav-status';
  bar.appendChild(crumbs);

  const sync = (): void => {
    back.disabled = !editor.canGoBack();
    fwd.disabled = !editor.canGoForward();
    const bl = editor.cameraHistory.backLabel();
    back.title = bl ? `Back to ${bl} (Alt+Left)` : 'Back (Alt+Left)';
    crumbs.textContent = editor.nav.length > 1 ? editor.nav.map((n) => n.name).join(' › ') : '';
  };
  editor.cameraHistory.subscribe(sync);
  setInterval(sync, 250);
  sync();

  app.appendChild(bar);
}

// ---------------------------------------------------------------------------
// Tidy menu — temporary; Wave 5's chrome agent owns the real menus.
// ---------------------------------------------------------------------------

function buildTidyMenu(app: HTMLElement, editor: Editor): void {
  const wrap = document.createElement('div');
  wrap.className = 'tidy-menu';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'nav-btn';
  toggle.textContent = 'Tidy ▾';
  toggle.title = 'Tidy up (Ctrl+Shift+T)';
  toggle.setAttribute('aria-haspopup', 'true');
  toggle.setAttribute('aria-expanded', 'false');
  wrap.appendChild(toggle);

  const list = document.createElement('div');
  list.className = 'tidy-list';
  list.setAttribute('role', 'menu');
  list.hidden = true;
  wrap.appendChild(list);

  const rows: { el: HTMLButtonElement; min: number }[] = [];
  for (const item of TIDY_MENU) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tidy-item';
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `<span>${item.label}</span>${item.shortcut ? `<kbd>${item.shortcut}</kbd>` : ''}`;
    b.addEventListener('click', () => {
      runTidy(editor, item.op);
      close();
    });
    list.appendChild(b);
    rows.push({ el: b, min: item.minSelection });
  }

  function open(): void {
    // Grey out what the current selection is too small for, rather than
    // letting someone pick "distribute" with two shapes and see nothing.
    const n = editor.selection.ids.length;
    for (const r of rows) r.el.disabled = n < r.min;
    list.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
  }
  function close(): void {
    list.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }

  toggle.addEventListener('click', () => (list.hidden ? open() : close()));
  document.addEventListener('pointerdown', (e) => {
    if (!wrap.contains(e.target as Node)) close();
  });
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      close();
      toggle.focus();
    }
  });

  app.appendChild(wrap);
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

function createToast(app: HTMLElement): { show(msg: string): void } {
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  app.appendChild(el);
  let timer = 0;

  return {
    show(msg: string) {
      el.textContent = msg;
      el.classList.add('is-visible');
      window.clearTimeout(timer);
      timer = window.setTimeout(() => el.classList.remove('is-visible'), 2200);
    },
  };
}

// ---------------------------------------------------------------------------
// Global keys not owned by a tool.
// ---------------------------------------------------------------------------

function wireGlobalKeys(
  editor: Editor,
  tools: ReturnType<typeof createToolManager>,
  shapeTool: ReturnType<typeof createShapeTool>,
  renderer: Renderer,
  hud: { refresh(): void }
): void {
  window.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    // The styles panel stops propagation at its root, but a capture-phase or
    // window listener would still see these; typing a hex value must not fire
    // single-letter tool shortcuts.
    if (t && typeof t.closest === 'function' && t.closest('.styles-panel')) return;

    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.shiftKey && e.key.toLowerCase() === 't') {
      runTidy(editor, { kind: 'tidy', strategy: 'auto' });
      e.preventDefault();
      return;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'l') {
      runTidy(editor, { kind: 'graph' });
      e.preventDefault();
      return;
    }
    if (mod && e.key.toLowerCase() === 'z') {
      if (e.shiftKey) editor.redo();
      else editor.undo();
      renderer.invalidate('all');
      e.preventDefault();
      return;
    }
    if (e.altKey && e.key === 'ArrowLeft') {
      editor.goBack();
      e.preventDefault();
      return;
    }
    if (e.altKey && e.key === 'ArrowRight') {
      editor.goForward();
      e.preventDefault();
      return;
    }
    if (e.key === 'Home') {
      editor.findNearestWork({ skipVisible: e.shiftKey });
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape' && editor.nav.length > 1) {
      editor.popLevel();
      e.preventDefault();
      return;
    }
    if (mod) return;

    // Tidy shortcuts. Checked before the single-letter tool keys so that
    // Alt+A aligns rather than selecting a tool.
    if (e.altKey) {
      const alt: Record<string, (typeof TIDY_MENU)[number]['op']> = e.shiftKey
        ? {
            h: { kind: 'distribute', axis: 'horizontal', mode: 'gaps' },
            v: { kind: 'distribute', axis: 'vertical', mode: 'gaps' },
          }
        : {
            a: { kind: 'align', edge: 'left' },
            d: { kind: 'align', edge: 'right' },
            w: { kind: 'align', edge: 'top' },
            s: { kind: 'align', edge: 'bottom' },
          };
      const op = alt[e.key.toLowerCase()];
      if (op) {
        runTidy(editor, op);
        e.preventDefault();
        return;
      }
    }

    if (e.shiftKey && e.key === '!') {
      editor.zoomToFit();
      e.preventDefault();
      return;
    }
    if (e.shiftKey && e.key === '@') {
      editor.zoomToSelection();
      e.preventDefault();
      return;
    }

    // Background cycling lives on a key with no tool claim.
    if (e.key === 'g') {
      const bg = editor.store.page.background;
      const next = BG_CYCLE[(BG_CYCLE.indexOf(bg.kind) + 1) % BG_CYCLE.length]!;
      editor.store.setBackground({ ...bg, kind: next });
      renderer.invalidate('all');
      hud.refresh();
      e.preventDefault();
      return;
    }
    if (e.key === 'k') {
      const next = editor.theme.effective === 'dark' ? 'light' : 'dark';
      editor.theme.setMode(next);
      e.preventDefault();
      return;
    }

    const spec = TOOLBAR.find((s) => s.key === e.key.toLowerCase());
    if (spec) {
      if (spec.geo) shapeTool.setKind(spec.geo);
      tools.setTool(spec.id);
      e.preventDefault();
    }
  });
}

// ---------------------------------------------------------------------------
// Dev HUD — becomes the real perf HUD in Wave 5.
// ---------------------------------------------------------------------------

function createHud(
  app: HTMLElement,
  renderer: Renderer,
  store: ReturnType<typeof createStore>,
  editor: Editor
): { refresh(): void } {
  const el = document.createElement('div');
  el.className = 'dev-hud';
  app.appendChild(el);

  const refresh = (): void => {
    const cam = store.page.camera;
    const s = renderer.stats;
    el.innerHTML = [
      `<b>${s.fps.toFixed(0)} fps</b> &middot; ${s.frameMs.toFixed(2)} ms`,
      `${s.visible} / ${s.total} shapes &middot; ${editor.selection.ids.length} selected`,
      `zoom &times;${formatScale(scaleOf(cam))} &middot; bg ${store.page.background.kind}`,
      `<span class="dev-hud-keys">G background &middot; K theme &middot; Ctrl+Z undo &middot; Home find work</span>`,
    ].join('<br>');
  };

  setInterval(refresh, 250);
  refresh();
  return { refresh };
}

function formatScale(s: number): string {
  if (s >= 1000 || s < 0.001) return s.toExponential(2);
  return s.toFixed(s < 1 ? 4 : 2);
}

boot();
