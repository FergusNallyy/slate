# Slate is embedded in AI Studio — a handoff note

**Date:** 2026-11-14
**Other project:** AI Studio, `C:\Game shit\ai studio` (Electron + Fastify + React, local models)
**Nothing in this repo was changed.** This file is the only addition. It exists so that whoever
works on Slate next knows there is now a second consumer, and what that consumer leans on.

## What AI Studio does with Slate

AI Studio has a new top-level **Canvas** page. It is Slate: the real store, history, renderer,
tools, theme and styles panel, compiled from `C:\Users\Fergu\Projects\slate\src` by AI Studio's
own Vite build. Not a copy, not a fork, not an iframe — the same files you edit here.

```
AI Studio                                         Slate (this repo)
  web/vite.config.js      alias @slate/* and @/*  ->  src/
  web/src/canvas/slate-mount.js   the ONLY file that imports Slate
  web/src/canvas/ops.js           LLM <-> shape translation
  web/src/pages/Canvas.jsx        board list, tool rail, ask bar
  web/src/styles/canvas.css       --t-* / --ui-* tokens, scoped
  server/routes/canvas.js         board + asset storage
  server/canvas/ai.js             the models
```

Around the canvas it adds what Slate does not have yet: boards saved to SQLite, image bytes on
disk, and three model-driven actions — **Draw** (an instruction becomes shapes in one undoable
transaction), **Ask** (a question answered from a PNG of the board when a vision model is
assigned, from a text listing of the shapes otherwise), **Paint** (a generated picture placed as
an image shape).

If this folder moves, AI Studio's build warns and its Canvas page shows setup instructions; the
rest of that app is unaffected. `STUDIO_SLATE_DIR` overrides the path.

## What it depends on (please don't quietly rename these)

Module paths and factory signatures, all as used by `src/main.ts` today:

| Import | Used for |
|---|---|
| `core/store` → `createStore`, `createEmptyDoc` | the document |
| `core/history` → `createHistory` | undo/redo |
| `core/camera` → `createCamera` | initial camera |
| `editor-impl` → `createEditor({ store, history, renderer, theme, host, onToast })` + `editor.attachTools(tools)` | the editor |
| `render/renderer` → `createRenderer`, `render/backends/canvas2d` → `createCanvas2DBackend` | drawing |
| `render/shapes/register` → `registerAllShapeUtils`, `render/shapes/image` → `setImageProvider` | shapes, image bitmaps |
| `tools/*` → every `create*Tool`, `tools/ToolManager` → `createToolManager`, `tools/arrow` → `installArrowSync`, `tools/image` → `attachImageInput` | tools |
| `ui/theme` → `createTheme`, `ui/styles-panel` → `mountStylesPanel` | theme and the style panel |
| `io/assets` → `createAssetStore`, `setAssetStore` | images |
| `layout/live-tidy` → `installLiveTidy`, `runTidy` | tidy |

Plus, from the frozen contracts: `Editor` (`selection`, `camera`, `zoomToFit`, `zoomToSelection`,
`findNearestWork`, `nav`, `goBack`/`goForward`, `host`, `dispose`), `Store.transact`'s `Mutator`
(`add`/`remove`), `ToolManager` (`setTool`, `currentId`, `subscribe`, `attach`, `detach`),
`Renderer.view` (`originX`, `originY`, `scale`, `dpr`), and the shape field names in
`core/types.ts` (AI Studio constructs `geo`, `text`, `note`, `frame`, `arrow` and `image` shapes
directly in a transaction).

DOM contract: three stacked `<canvas data-layer="static|active|overlay">` inside the host (AI
Studio composites static+active for the picture it shows the vision model), and the
`.canvas-host` / `.text-editor` / `.styles-panel` class names.

## Two things it deliberately does differently from `main.ts`

1. **The theme is scoped to the host element.** `createTheme(document.documentElement)` would
   fight AI Studio, which already owns `data-theme` on `<html>` for its own six themes. It passes
   the canvas host instead, and defines the `--t-*` and `--ui-*` tokens on that element rather
   than importing `styles/tokens.css` (whose dark block is keyed on `:root[data-theme='dark']`).
   `styles/app.css` is not imported at all — it carries `html`/`body`/`#app` resets.
   *If a Wave 5 theme change assumes it owns `:root`, it will break this.* Reading tokens from
   the element given to `createTheme` is the property that matters.
2. **Shortcuts are bound to the host, not to `window`** — AI Studio owns the rest of the
   keyboard. `ToolManager.attach` keeps its own window listeners, which is fine; it guards
   editable targets.

## Gaps in Slate that AI Studio is currently filling

These are places where Slate's own Wave 4/5 work will eventually overlap. Worth knowing before
you build them, so the two do not collide.

- **`doc.assets` is never written.** `tools/image.ts` calls `getAssetStore().addAsset()`, but
  nothing puts the returned `AssetRef` into the document, so a saved board would lose its images.
  AI Studio wraps the asset store to record the refs and fills `doc.assets` when it saves. A
  `Store` method for this (or having `addAsset` take the store) would be the better home.
- **No persistence.** AI Studio serialises the whole `Doc` to JSON and `PUT`s it ~1.2 s after the
  last edit. `Doc` is plain JSON today; if a future shape field holds a `Map`, a class instance or
  a cyclic reference, saving breaks silently. Worth keeping "a Doc is JSON" as a rule.
- **Asset bytes.** `setAssetStore` is used exactly as the module note describes a Wave 4 platform
  would: AI Studio supplies an `AssetSink` that `PUT`s to its server (`data/canvas/<sha1>.<ext>`)
  instead of IndexedDB. That seam is good; please keep `AssetSink` to `write`/`read`.
- **`.styles-panel` sets no position**, so it lands wherever flow puts it. AI Studio pins it from
  the outside. If Wave 5 gives it a position, say so — the override will need removing.
- **The scaffolding in `main.ts`** (toolbar, nav bar, tidy menu, dev HUD, `window.slate`) is not
  used; AI Studio draws its own chrome. When Wave 5's real chrome lands, it would help if mounting
  it were opt-in (a `mountChrome(editor)` call) rather than something `boot()` does unconditionally
  — otherwise a host app gets two toolbars.

## Running both

```
cd "C:\Game shit\ai studio" && npm run build   # compiles Slate into the Canvas page
```

Slate's own `npm run dev` / `npm test` / `npm run check` are untouched and still the place to work
on Slate. AI Studio only ever reads `src/`.

## Contract check

AI Studio has a test at `server/test/canvas.test.js` for its side (storage, routes, and the
adults-only screen on painted pictures). It does **not** type-check Slate — AI Studio's build
transpiles TypeScript without checking it, so `npm run check` **in this repo** is still the only
thing standing between a type error here and a runtime error there.
