/**
 * Image tool (ToolId 'image'), plus the global paste and drop input that places
 * images whichever tool is active.
 *
 * Wiring (done by the app shell, not here):
 *   - register `createImageTool()` with the ToolManager;
 *   - call `attachImageInput(editor, canvasHost)` once after the editor exists.
 *     It returns a detach function.
 *
 * Every placement is: await all decodes FIRST, then open one transaction and add
 * the shapes synchronously. A transaction is never held open across an await.
 */

import type { AssetRef, Pointer, Vec } from '@/core/types';
import { scaleOf } from '@/core/camera';
import type { Editor } from '@/editor';
import type { Tool } from '@/tools/ToolManager';
import {
  ACCEPTED_IMAGE_ACCEPT,
  AssetError,
  getAssetStore,
  isSupportedMime,
  normaliseMime,
} from '@/io/assets';

/** Images are placed at most this fraction of the visible viewport, per axis. */
export const FIT_FRACTION = 0.6;
/** World-unit offset between successive files dropped or picked together. */
export const CASCADE_STEP = 24;

/** The part of File/Blob the placement needs. */
export interface ImageSource {
  readonly type: string;
  readonly name?: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

// ---------------------------------------------------------------------------
// Pure sizing maths
// ---------------------------------------------------------------------------

/**
 * Scale `natural` down, never up, so it fits within maxW x maxH with the aspect
 * ratio kept. An image already small enough comes back unchanged.
 */
export function fitNaturalSize(
  natural: { w: number; h: number },
  maxW: number,
  maxH: number,
): { w: number; h: number } {
  if (!(natural.w > 0) || !(natural.h > 0)) return { w: 1, h: 1 };
  const s = Math.min(1, maxW / natural.w, maxH / natural.h);
  if (!(s > 0) || !Number.isFinite(s)) return { w: natural.w, h: natural.h };
  return { w: natural.w * s, h: natural.h * s };
}

/** Largest world-unit box an image may occupy, for a viewport and zoom. */
export function maxPlacementSize(
  vw: number,
  vh: number,
  zoom: number,
  fraction = FIT_FRACTION,
): { w: number; h: number } {
  const z = zoom > 0 ? zoom : 1;
  return { w: (vw / z) * fraction, h: (vh / z) * fraction };
}

/** Offset for the i-th of several files placed together: a diagonal cascade. */
export function cascadeOffset(i: number, step = CASCADE_STEP): number {
  return i * step;
}

/** Top-left world position that centres a box of size `size` on `at`, cascaded by `i`. */
export function centredTopLeft(at: Vec, size: { w: number; h: number }, i: number): Vec {
  const c = cascadeOffset(i);
  return { x: at.x - size.w / 2 + c, y: at.y - size.h / 2 + c };
}

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------

/** MIME for a picked/dropped file. Browsers sometimes leave `type` empty for SVG. */
export function mimeOf(file: ImageSource): string {
  if (file.type) return normaliseMime(file.type);
  const name = (file.name ?? '').toLowerCase();
  if (name.endsWith('.svg')) return 'image/svg+xml';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.webp')) return 'image/webp';
  return '';
}

export function isImageFile(file: ImageSource): boolean {
  return file.type.startsWith('image/') || isSupportedMime(mimeOf(file));
}

function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable === true;
}

/** Files staged for placement, per editor. Consumed on the next click with the tool active. */
const staged = new WeakMap<Editor, readonly ImageSource[]>();

/** Stage files for the image tool and activate it. A click then places them. */
export function stageImages(editor: Editor, files: readonly ImageSource[]): void {
  if (files.length === 0) return;
  staged.set(editor, files);
  editor.setTool('image');
}

function takeStaged(editor: Editor): readonly ImageSource[] | null {
  const files = staged.get(editor);
  if (!files) return null;
  staged.delete(editor);
  return files;
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

/**
 * Decode every file, then add one image shape per successful decode inside a
 * single 'Add image' transaction, centred on `at`. Failures become toasts; the
 * successful ones still land. Resolves with the number placed.
 */
export async function placeImageFiles(
  editor: Editor,
  files: readonly ImageSource[],
  at: Vec,
): Promise<number> {
  const store = getAssetStore();

  // Phase 1 (async): hash, decode, persist. No transaction is open here.
  const settled = await Promise.allSettled(
    files.map(async (file): Promise<AssetRef> => {
      const mime = mimeOf(file);
      if (!isSupportedMime(mime)) {
        throw new AssetError(`${file.name ?? 'This file'} is not a supported image type`);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      return store.addAsset(bytes, mime);
    }),
  );

  const refs: AssetRef[] = [];
  const messages: string[] = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') refs.push(r.value);
    else messages.push(r.reason instanceof Error ? r.reason.message : 'Could not add that image');
  }
  if (messages.length > 0) editor.toast(messages[0]!);
  if (refs.length === 0) return 0;

  // Phase 2 (sync): one undoable transaction, no awaits inside.
  const zoom = scaleOf(editor.camera);
  const max = maxPlacementSize(editor.vw, editor.vh, zoom);
  const ids = editor.store.transact('Add image', (tx) =>
    refs.map((ref, i) => {
      const size = fitNaturalSize({ w: ref.w, h: ref.h }, max.w, max.h);
      const pos = centredTopLeft(at, size, i);
      return tx.add({
        type: 'image',
        x: pos.x,
        y: pos.y,
        w: size.w,
        h: size.h,
        asset: ref.id,
        naturalW: ref.w,
        naturalH: ref.h,
        crop: { x: 0, y: 0, w: 1, h: 1 },
      }).id;
    }),
  );
  editor.selection.set(ids);
  return ids.length;
}

function viewCentre(editor: Editor): Vec {
  return { x: editor.camera.cx, y: editor.camera.cy };
}

function worldFromClient(editor: Editor, host: HTMLElement, clientX: number, clientY: number): Vec {
  const rect = host.getBoundingClientRect();
  return editor.tools.toWorld({ x: clientX - rect.left, y: clientY - rect.top });
}

// ---------------------------------------------------------------------------
// File picker
// ---------------------------------------------------------------------------

function openPicker(editor: Editor): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = ACCEPTED_IMAGE_ACCEPT;
  input.multiple = true;
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    if (files.length > 0) void placeImageFiles(editor, files, viewCentre(editor));
    if (editor.tools.currentId === 'image') editor.setTool('select');
  });
  input.addEventListener('cancel', () => {
    if (editor.tools.currentId === 'image') editor.setTool('select');
  });
  input.click();
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

export function createImageTool(): Tool {
  return {
    id: 'image',
    cursor: 'copy',
    // Returns to select after one gesture, or after the picker closes.
    oneShot: true,

    onEnter(editor) {
      // With files already staged, the next click places them. Otherwise open the picker.
      if (!staged.has(editor)) openPicker(editor);
    },

    onExit(editor) {
      staged.delete(editor);
    },

    onPointerDown(editor, p: Pointer) {
      const files = takeStaged(editor);
      if (files) {
        void placeImageFiles(editor, files, p.world);
      } else {
        openPicker(editor);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Global paste and drop
// ---------------------------------------------------------------------------

/**
 * Paste and drop work whichever tool is active. Call once after the editor
 * exists; the returned function removes the listeners.
 *
 * Paste places at the last pointer position over the canvas, or the view centre
 * if the pointer has not been over it yet. Drop places at the drop point.
 */
export function attachImageInput(editor: Editor, host: HTMLElement): () => void {
  function onPaste(e: ClipboardEvent): void {
    if (isEditableTarget(e.target)) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
      const f = item.getAsFile();
      if (f) files.push(f);
    }
    if (files.length === 0) return;
    e.preventDefault();
    const at = editor.tools.pointer?.world ?? viewCentre(editor);
    void placeImageFiles(editor, files, at);
  }

  function onDragOver(e: DragEvent): void {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }

  function onDrop(e: DragEvent): void {
    const dt = e.dataTransfer;
    if (!dt || dt.files.length === 0) return;
    const all = Array.from(dt.files);
    const images = all.filter(isImageFile);
    if (images.length === 0) {
      e.preventDefault();
      editor.toast('Only images can be dropped here');
      return;
    }
    e.preventDefault();
    const at = worldFromClient(editor, host, e.clientX, e.clientY);
    void placeImageFiles(editor, images, at);
  }

  window.addEventListener('paste', onPaste);
  host.addEventListener('dragover', onDragOver);
  host.addEventListener('drop', onDrop);
  return () => {
    window.removeEventListener('paste', onPaste);
    host.removeEventListener('dragover', onDragOver);
    host.removeEventListener('drop', onDrop);
  };
}
