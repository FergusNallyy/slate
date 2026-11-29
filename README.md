# Slate

An infinite-canvas whiteboard for Windows. You can pan and zoom as far as you like, keep as many boards as you want, and every board is saved as a plain file in `Documents\Whiteboards`.

Built with [Tauri 2](https://tauri.app) and TypeScript, without a UI framework. The canvas renderer, ink engine and layout code are all written for this project.

## Download

Get the latest Windows installer (`Slate_<version>_x64-setup.exe`) from the [Releases page](https://github.com/FergusNallyy/slate/releases/latest) and run it. Slate installs for your user account only and adds a Start-menu entry. To remove it, go to **Settings → Apps → Installed apps**.

The installer isn't code-signed, so Windows SmartScreen may say "Windows protected your PC". Click **More info → Run anyway**.

Requires Windows 10 or 11 with WebView2, which Windows 11 already includes; the installer fetches it if it's missing. Your boards are saved in `Documents\Whiteboards` and are not touched by installing, updating or uninstalling.

## Features

**Canvas**
- Infinite pan and zoom. Coordinates stay precise even very far from the origin or deep into a zoom.
- Fast on large boards: a tile cache and level-of-detail rendering keep 20,000 shapes smooth.
- Dots, grid, lines, isometric or plain background (press `G` to cycle).
- Light and dark themes (press `K`).
- Minimap, multiple pages per board, layers panel, frames you can dive into.

**Drawing**
- A pen with smoothed, tapered ink: input stabilisation, simulated pressure for mouse input, real pressure for pens.
- Line thickness follows the zoom, so a stroke drawn while zoomed in stays fine.
- Highlighter, eraser, shapes (rectangle, ellipse, diamond and more), arrows, text, sticky notes, frames and images (paste or drop them in too).
- Right-click any tool on the toolbar to change its settings (thickness, smoothing, taper and so on).
- Laser pointer, measuring tool and a style picker that copies colours from an existing shape.

**Staying organised**
- **Tidy**: arrange the selection into rows, columns or a grid, lay out a diagram automatically, align, distribute and match sizes. You can also turn on **Live tidy** so things stay arranged as you work.
- **Find my work** (`Home`) flies you to the nearest content when you're lost; `Shift+Home` jumps to the next cluster.
- **Links**: select something, press `Ctrl+L`, then choose another shape or frame (on any page) or type a web address. Clicking the link flies you there, and **Back** (`Alt+←`) returns you.
- Command palette (`Ctrl+K`) for everything, plus a shortcut sheet (`?`).
- Presentation mode (`F5`) hides all the editing controls.

**Your files**
- Each board is one readable `.wb.json` file. Back it up, sync it or version it like any other file.
- Autosave with a crash-recovery journal. Deleted boards go to a trash folder first.
- Export the whole board or the selection to PNG, SVG or JSON, or copy it as PNG.

## Keyboard shortcuts

| Tools | | Navigation | |
|---|---|---|---|
| Select | `V` | Zoom to fit | `Shift+1` |
| Pan (or hold Space) | `H` | Zoom to selection | `Shift+2` |
| Pen | `P` | Zoom to 100% | `Shift+0` |
| Highlighter | `I` | Zoom in / out | `Ctrl+=` / `Ctrl+-` |
| Eraser | `E` | Find my work | `Home` |
| Shapes (rectangle, ellipse, diamond) | `R` / `O` / `D` | Next cluster | `Shift+Home` |
| Arrow | `A` | Back / Forward | `Alt+←` / `Alt+→` |
| Text | `T` | Leave a frame | `Esc` |
| Sticky note | `N` | Open board | `Ctrl+O` |
| Frame | `F` | Command palette | `Ctrl+K` |
| Image | `U` | All shortcuts | `?` |
| Laser / Measure / Pick style | `L` / `M` / `C` | Present | `F5` |

| Editing | |
|---|---|
| Undo / Redo | `Ctrl+Z` / `Ctrl+Shift+Z` |
| Cut / Copy / Paste / Duplicate | `Ctrl+X` / `C` / `V` / `D` |
| Select all / Delete | `Ctrl+A` / `Delete` |
| Link | `Ctrl+L` |
| Tidy up / Auto-layout diagram | `Ctrl+Shift+T` / `Ctrl+Shift+L` |
| Align left / right / top / bottom | `Alt+A` / `D` / `W` / `S` |
| Distribute horizontally / vertically | `Alt+Shift+H` / `V` |
| Layers / Minimap panels | `Alt+1` / `Alt+2` |

## Where boards are stored

```
Documents\Whiteboards\
  <name>-<id>.wb.json   one file per board
  assets\               images placed on boards
  .library.json         gallery index (a cache, rebuilt from the files if missing)
  .thumbs\              gallery thumbnails
  .journal\             crash-recovery snapshots between saves
  .trash\               deleted boards
```

Saves are atomic: each board is written to a temporary file and then swapped into place, so a crash can't leave half a file behind. The app can only read and write inside this folder.

Older board files are upgraded automatically when you open them. The format is versioned, and each upgrade step has its own tests.

## Building

Requirements: Node 20+, a Rust toolchain (`rustup`), and WebView2 (already included with Windows 11).

```bash
npm install
```

Run the desktop app in development mode (hot reload):

```bash
npm run tauri dev
```

Run in a browser only (boards go to IndexedDB, not your drive), at http://localhost:5190:

```bash
npm run dev
```

Build installers (`.msi` and `.exe`) into `src-tauri/target/release/bundle/`:

```bash
npm run tauri build
```

Type-check and run the tests:

```bash
npm run check
```

```bash
npm test
```

## Project layout

```
src/
  core/      document model, store, history, camera, ids (fractional indexing), ink outline
  render/    canvas renderer, tile cache, per-shape drawing
  tools/     select, draw, eraser, shapes, arrows, text and the other tools
  layout/    tidy, align/distribute, graph layout, live tidy
  io/        file format and migrations, autosave, Tauri/browser storage, export, assets
  ui/        toolbar, top bar, panels, minimap, context menu, command palette, dialogs
  dev/       perf HUD (F9) and the stress/benchmark harness (dev builds only)
src-tauri/   Rust side: atomic writes, save dialogs, file-system scope
```

In a dev build, `window.slateDev.stress(n)` fills the board with `n` shapes and `window.slateDev.bench()` runs the rendering benchmark.

`INTEGRATION-ai-studio.md` describes how to embed the editor in another app.
