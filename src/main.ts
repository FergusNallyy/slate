/**
 * Bootstrap. Owned by the director — the integration point where each wave's
 * modules get wired together.
 *
 * Everything the app shows is mounted here: the canvas and tools, the chrome
 * (tool rail, top bar, context menus, command palette, panels), presentation
 * and accessibility, and the board session (gallery, autosave, recovery).
 *
 * Key routing, in order:
 *   1. Text inputs, the styles panel, dialogs: own their keys.
 *   2. The tool manager (window listener, registered first): the active tool
 *      gets first refusal, and Escape cancels a gesture in progress.
 *   3. The command keymap (window listener, registered after): every other
 *      shortcut, from the single registry the palette and cheat sheet show.
 * A key a tool claims is preventDefault-ed, and the keymap skips those, so
 * nothing ever fires twice.
 */

import '@/styles/tokens.css';
import '@/styles/app.css';
// a11y.ts deliberately does not import its own styles (they must load after
// app.css); without this its screen-reader text is printed on screen.
import '@/ui/a11y.css';

import { invoke } from '@tauri-apps/api/core';

import { createStore, createEmptyDoc } from '@/core/store';
import { createHistory } from '@/core/history';
import { createTheme } from '@/ui/theme';
import { createCanvas2DBackend } from '@/render/backends/canvas2d';
import { createRenderer } from '@/render/renderer';
import { createEditor } from '@/editor-impl';
import { createToolManager } from '@/tools/ToolManager';
import { registerAllShapeUtils } from '@/render/shapes/register';
import { createCamera } from '@/core/camera';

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
import { mountToolbar } from '@/ui/toolbar';
import { mountTopbar } from '@/ui/topbar';
import { mountContextMenu, type EditActions } from '@/ui/context-menu';
import { registerCommand, setCommandHost } from '@/ui/commands';
import { mountCommandPalette } from '@/ui/command-palette';
import { mountMinimap, type MinimapHandle } from '@/ui/minimap';
import { mountPages } from '@/ui/pages';
import { mountLayers, type LayersHandle } from '@/ui/layers';
import { mountPresentation } from '@/ui/presentation';
import { mountA11y, type A11yHandle } from '@/ui/a11y';
import { mountLinkDialog } from '@/ui/link-dialog';
import { mountLibrary } from '@/ui/library';

import { getAssetStore, createAssetStore, setAssetStore } from '@/io/assets';
import { installLiveTidy } from '@/layout/live-tidy';
import { installLayoutSettleGuards } from '@/layout/animate';
import { createTauriBoardFs, createTauriAssetSink, isTauri } from '@/io/fs-tauri';
import { createBrowserBoardFs } from '@/io/fs-browser';
import { createAutosave, checkRecovery, describeRecovery, type Autosave, type SaveState } from '@/io/autosave';
import { queueThumbnail } from '@/io/thumbs';
import { setImageProvider } from '@/render/shapes/image';

import type { BoardFs } from '@/io/fs';
import type { BoardId, ToolId } from '@/core/types';
import type { Editor } from '@/editor';

function boot(): void {
  const app = document.getElementById('app');
  if (!app) throw new Error('#app missing');

  // Shape utils must be registered before the first frame, or the renderer
  // falls back to drawing plain outlined boxes.
  registerAllShapeUtils();

  // -- storage backends ----------------------------------------------------
  // The desktop shell writes real files; a plain browser tab falls back to
  // IndexedDB so `npm run dev` works without Tauri. The asset store must be
  // swapped in BEFORE anything captures it (the image provider below does).
  const fs = isTauri() ? createTauriBoardFs() : createBrowserBoardFs();
  if (isTauri()) setAssetStore(createAssetStore({ sink: createTauriAssetSink() }));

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
  const editor = createEditor({
    store,
    history,
    renderer,
    theme,
    host,
    onToast: toast.show,
    // In the desktop app, web links go to the system browser.
    ...(isTauri()
      ? { openExternal: async (href: string) => (await import('@tauri-apps/plugin-opener')).openUrl(href) }
      : {}),
  });

  // -- tools -------------------------------------------------------------------
  const tools = createToolManager(editor);
  editor.attachTools(tools);

  const shapeTool = createShapeTool();
  const penTool = createDrawTool('draw');
  const highlighterTool = createDrawTool('highlighter');
  const eraserTool = createEraserTool('object');
  const arrowTool = createArrowTool('elbow');
  tools.register(createSelectTool());
  tools.register(createHandTool());
  tools.register(shapeTool);
  tools.register(penTool);
  tools.register(highlighterTool);
  tools.register(eraserTool);
  tools.register(createTextTool());
  tools.register(createNoteTool());
  tools.register(createFrameTool());
  tools.register(createLaserTool());
  tools.register(createEyedropperTool());
  tools.register(createMeasureTool());
  tools.register(createImageTool());
  tools.register(arrowTool);
  // Registers the tool manager's window key listener. It must come before
  // the command keymap below so tools get first refusal (see header).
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

  // Live tidy: opt-in per frame, re-tidies a frame's contents shortly after
  // you stop editing inside it. Off unless a frame sets liveTidy.
  installLiveTidy(editor);
  // A hidden tab freezes rAF, so a backgrounded animation would otherwise sit
  // unfinished with no undo entry for it.
  installLayoutSettleGuards(store);

  // -- board session (gallery, autosave) -----------------------------------------
  // Created before the chrome so menus can call into it; it does nothing
  // until start().
  const a11yRef: { current: A11yHandle | null } = { current: null };
  const session = createBoardSession({
    app,
    host,
    editor,
    fs,
    toast,
    onSaveState: (s) => a11yRef.current?.announceSaveState(s),
  });

  // -- chrome --------------------------------------------------------------------
  mountStylesPanel(editor, host);

  // The settings popover (right-click a tool) needs the tool objects to apply
  // saved settings at startup, not just when each tool is first picked.
  const toolsById: Partial<Record<ToolId, unknown>> = {
    draw: penTool,
    highlighter: highlighterTool,
    eraser: eraserTool,
    arrow: arrowTool,
  };
  mountToolbar(app, editor, tools, shapeTool, { getTool: (id) => toolsById[id] });

  // Exports: a native Save dialog on the desktop, a download in a browser.
  // Both the menus and the command palette go through this one hook.
  setCommandHost({
    setGeoKind: (kind) => shapeTool.setKind(kind),
    newBoard: () => session.showGallery(),
    openBoardLibrary: () => session.showGallery(),
    ...(isTauri() ? { saveFile: (blob: Blob, name: string) => saveViaDialog(blob, name, toast) } : {}),
  });

  const linkDialog = mountLinkDialog(editor, app);
  const actions: Partial<EditActions> = {
    // A real dialog that can link to shapes on the board, not just URLs.
    addLink: (ids) => linkDialog.open(ids),
  };

  mountTopbar(app, editor, {
    actions,
    onShowBoards: () => void session.showGallery(),
    onRename: (name) => void session.rename(name),
  });
  mountContextMenu(editor, { actions, container: app });

  const panels = mountPanels(app, editor);

  const presentation = mountPresentation(editor, app, {
    // Presenting is for looking, not editing: hide every piece of chrome.
    onChange: (s) => app.classList.toggle('is-presenting', s.active),
  });

  a11yRef.current = mountA11y(editor, {});

  registerAppCommands({ linkDialog, presentation, panels });

  // Ctrl+K palette, ? cheat sheet, and the keymap for every command. Bound
  // on window, after the tool manager (see header for why the order matters).
  mountCommandPalette(editor, { parent: app, shortcutTarget: window });

  if (import.meta.env.DEV) {
    // F9 toggles the perf HUD; window.slateDev has stress()/bench() for the
    // 20k-shape benchmark. Neither ships in a release build.
    void import('@/dev/perf-hud').then(({ mountPerfHud }) => mountPerfHud(app, editor, { toggleKey: 'F9' }));
    void import('@/dev/bench-entry').then(({ installDevGlobals }) => installDevGlobals({ store, renderer, editor }));
  }

  store.setCamera(createCamera(0, 0, 1));
  renderer.start();
  void session.start();

  Object.assign(window as unknown as Record<string, unknown>, {
    slate: { store, history, renderer, theme, editor, tools, fs, session, presentation, panels },
  });
}

// ---------------------------------------------------------------------------
// Panels — minimap, pages, layers.
// ---------------------------------------------------------------------------

const PANEL_PREFS_KEY = 'slate.panels.v1';

interface PanelPrefs {
  minimap: boolean;
  layers: boolean;
}

function loadPanelPrefs(): PanelPrefs {
  const fallback: PanelPrefs = { minimap: true, layers: false };
  try {
    const raw = window.localStorage.getItem(PANEL_PREFS_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<PanelPrefs>;
    return { minimap: p.minimap ?? fallback.minimap, layers: p.layers ?? fallback.layers };
  } catch {
    return fallback;
  }
}

function savePanelPrefs(p: PanelPrefs): void {
  try {
    window.localStorage.setItem(PANEL_PREFS_KEY, JSON.stringify(p));
  } catch {
    // Remembering panel visibility is a convenience; never fail over it.
  }
}

export interface Panels {
  readonly minimapShown: boolean;
  readonly layersShown: boolean;
  toggleMinimap(): void;
  toggleLayers(): void;
}

function mountPanels(app: HTMLElement, editor: Editor): Panels {
  const prefs = loadPanelPrefs();

  // Pages: a strip along the bottom centre. Always shown; it is how you
  // know a board has more than one page at all.
  mountPages(app, editor);

  // Minimap and layers are created on demand and destroyed when hidden, so a
  // hidden panel costs nothing per frame.
  let minimap: MinimapHandle | null = null;
  const showMinimap = (on: boolean): void => {
    if (on && !minimap) minimap = mountMinimap(app, editor);
    if (!on && minimap) {
      minimap.destroy();
      minimap = null;
    }
  };

  // Layers live in a dock beside the tool rail, clear of the styles panel on
  // the right.
  const dock = document.createElement('div');
  dock.className = 'sl-layers-dock';
  dock.hidden = true;
  app.appendChild(dock);
  let layers: LayersHandle | null = null;
  const showLayers = (on: boolean): void => {
    dock.hidden = !on;
    if (on && !layers) layers = mountLayers(dock, editor, { placement: 'static' });
    if (!on && layers) {
      layers.destroy();
      layers = null;
    }
  };

  showMinimap(prefs.minimap);
  showLayers(prefs.layers);

  return {
    get minimapShown() {
      return minimap !== null;
    },
    get layersShown() {
      return layers !== null;
    },
    toggleMinimap() {
      prefs.minimap = minimap === null;
      showMinimap(prefs.minimap);
      savePanelPrefs(prefs);
    },
    toggleLayers() {
      prefs.layers = layers === null;
      showLayers(prefs.layers);
      savePanelPrefs(prefs);
    },
  };
}

// ---------------------------------------------------------------------------
// App-level commands (the registry's built-ins cover tools, edit, tidy, view
// and navigation; these need objects only the host has).
// ---------------------------------------------------------------------------

function registerAppCommands(deps: {
    linkDialog: ReturnType<typeof mountLinkDialog>;
  presentation: ReturnType<typeof mountPresentation>;
  panels: Panels;
}): void {
  const { linkDialog, presentation, panels } = deps;
  registerCommand({
    id: 'edit.link',
    title: 'Link to…',
    group: 'Edit',
    shortcut: 'Ctrl+L',
    keywords: ['link', 'teleport', 'jump', 'hyperlink', 'url', 'reference'],
    reason: 'Select the shape that should jump somewhere',
    enabled: (e) => !e.selection.isEmpty,
    run: (e) => linkDialog.open(e.selection.ids),
  });
  registerCommand({
    id: 'view.present',
    title: 'Present frames as slides',
    group: 'View',
    shortcut: 'F5',
    keywords: ['slideshow', 'presentation', 'slides', 'frames'],
    reason: 'Add a frame to present',
    enabled: (e) => Object.values(e.store.page.shapes).some((s) => s.type === 'frame'),
    run: () => void presentation.start(),
  });
  registerCommand({
    id: 'view.layers',
    title: 'Show or hide layers',
    group: 'View',
    shortcut: 'Alt+1',
    keywords: ['layers', 'outline', 'tree', 'z-order'],
    enabled: () => true,
    run: () => panels.toggleLayers(),
  });
  registerCommand({
    id: 'view.minimap',
    title: 'Show or hide minimap',
    group: 'View',
    shortcut: 'Alt+2',
    keywords: ['overview', 'map', 'navigator'],
    enabled: () => true,
    run: () => panels.toggleMinimap(),
  });
}

// ---------------------------------------------------------------------------
// Desktop export saving.
// ---------------------------------------------------------------------------

/**
 * Hand an export to the native side, which asks where to save it and writes
 * it there (see save_export in src-tauri/src/lib.rs). The webview itself can
 * only write inside the board library; this keeps it that way.
 */
async function saveViaDialog(blob: Blob, fileName: string, toast: { show(m: string): void }): Promise<void> {
  const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
  const saved = await invoke<string | null>('save_export', { fileName, bytes });
  if (saved) toast.show(`Saved ${saved}`);
}

// ---------------------------------------------------------------------------
// Board session — gallery, open, rename, autosave, crash recovery.
// ---------------------------------------------------------------------------

interface SessionOpts {
  app: HTMLElement;
  host: HTMLElement;
  editor: Editor;
  fs: BoardFs;
  toast: { show(msg: string): void };
  onSaveState?: (state: SaveState) => void;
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
    opts.onSaveState?.(state);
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

  function startAutosave(): void {
    autosave = createAutosave({
      store,
      fs,
      // Never write mid-gesture: the document is in an intermediate state.
      isBusy: () => editor.tools.gesturing,
      onState: showSaveState,
    });
  }

  async function stopAutosave(): Promise<void> {
    if (!autosave) return;
    await autosave.flush().catch(() => undefined);
    autosave.dispose();
    autosave = null;
  }

  async function openBoard(id: BoardId): Promise<void> {
    // Flush the board we are leaving before touching the next one.
    await stopAutosave();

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
    startAutosave();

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

  /**
   * Rename the open board: its title, its file name and its library entry.
   *
   * fs.rename rewrites the file, which changes its revision token. The
   * running autosave would then see a revision it did not write and report a
   * conflict on its next save, so it is flushed first and restarted after.
   */
  async function rename(title: string): Promise<void> {
    const next = title.trim();
    if (!currentBoard || next === '' || next === store.doc.title) return;
    await stopAutosave();
    (store.doc as { title: string }).title = next;
    document.title = `${next} — Slate`;
    try {
      await fs.rename(currentBoard, next);
    } catch (err) {
      toast.show(`Could not rename the board file: ${String((err as Error)?.message ?? err)}`);
    } finally {
      startAutosave();
    }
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
    rename,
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
      timer = window.setTimeout(() => el.classList.remove('is-visible'), 2600);
    },
  };
}

boot();
