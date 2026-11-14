/**
 * Board storage — the interface between Slate and wherever boards live.
 *
 * FROZEN CONTRACT. Owned by the director.
 *
 * There are three implementations by design:
 *  - `createTauriBoardFs()`   the real one: files in Documents\Whiteboards.
 *  - `createBrowserBoardFs()` IndexedDB, so `npm run dev` works in a plain tab.
 *  - a host-supplied one      (AI Studio stores boards in SQLite over HTTP —
 *                             see INTEGRATION-ai-studio.md). Keep this
 *                             interface small enough that a host can satisfy it.
 *
 * Everything is async and everything can fail. Disks fill up, files get locked
 * by sync clients, and a board someone deleted in Explorer while the app was
 * open simply is not there any more. Callers must handle rejection; this
 * interface never silently swallows an error.
 */

import type { BoardId, BoardMeta, Doc } from '@/core/types';

/** Why a storage operation failed, for messages the user can act on. */
export type BoardFsErrorKind =
  | 'not-found'
  | 'permission'
  | 'conflict'
  | 'corrupt'
  | 'disk-full'
  | 'unsupported'
  | 'unknown';

export class BoardFsError extends Error {
  readonly kind: BoardFsErrorKind;
  readonly boardId: BoardId | null;
  constructor(kind: BoardFsErrorKind, message: string, boardId: BoardId | null = null) {
    super(message);
    this.name = 'BoardFsError';
    this.kind = kind;
    this.boardId = boardId;
  }
}

export interface SaveResult {
  /**
   * Opaque token identifying the version just written. Pass it back on the
   * next save; a mismatch means the file changed underneath us (another
   * window, a sync client) and the save is rejected as a 'conflict' rather
   * than silently clobbering it.
   */
  revision: string;
  savedAt: number;
  bytes: number;
}

export interface BoardFs {
  /** Human-readable location, for the settings pane ("Documents\Whiteboards"). */
  describe(): string;

  /** Create the library if it does not exist. Safe to call repeatedly. */
  init(): Promise<void>;

  /** Every board, newest-modified first. Cheap: reads the index, not the boards. */
  list(): Promise<BoardMeta[]>;

  /** Full document. Rejects 'not-found' when the board is gone. */
  load(id: BoardId): Promise<Doc>;

  /**
   * Write a board. MUST be atomic: write a temp file, fsync, then rename over
   * the target, so a crash or a full disk can never leave a half-written board.
   * Pass the `revision` from the previous save to detect concurrent writes.
   */
  save(doc: Doc, expectedRevision?: string): Promise<SaveResult>;

  create(title: string, doc?: Doc): Promise<BoardMeta>;
  rename(id: BoardId, title: string): Promise<void>;
  duplicate(id: BoardId): Promise<BoardMeta>;

  /**
   * Move to trash. NOT a hard delete — boards represent real work and a
   * mis-click must be recoverable. `purge` is the irreversible one and is
   * only ever called with explicit user confirmation.
   */
  trash(id: BoardId): Promise<void>;
  restore(id: BoardId): Promise<void>;
  listTrash(): Promise<BoardMeta[]>;
  purge(id: BoardId): Promise<void>;

  /** Gallery thumbnail as a displayable URL, or null when none exists yet. */
  thumbUrl(id: BoardId): Promise<string | null>;
  writeThumb(id: BoardId, png: Blob): Promise<void>;

  setTags(id: BoardId, tags: string[]): Promise<void>;
  setFavourite(id: BoardId, favourite: boolean): Promise<void>;

  /**
   * Recovery journal. Autosave appends the latest document here between real
   * saves; on startup an entry newer than the saved board means the app died
   * with unsaved work, and the user is offered it.
   */
  writeJournal(id: BoardId, doc: Doc): Promise<void>;
  readJournal(id: BoardId): Promise<{ doc: Doc; at: number } | null>;
  clearJournal(id: BoardId): Promise<void>;
}

/** Where the library lives. The Tauri implementation resolves this to a path. */
export interface LibraryLocation {
  /** 'documents' is Documents\Whiteboards; 'custom' uses `path`. */
  kind: 'documents' | 'custom';
  path?: string;
}

export const DEFAULT_LIBRARY: LibraryLocation = { kind: 'documents' };

/** File naming, shared by every implementation so libraries stay portable. */
export const BOARD_EXT = '.wb.json';
export const LIBRARY_INDEX = '.library.json';
export const ASSETS_DIR = 'assets';
export const THUMBS_DIR = '.thumbs';
export const TRASH_DIR = '.trash';
export const JOURNAL_DIR = '.journal';

/**
 * `<slug>-<id>.wb.json`. The slug is cosmetic — it makes the folder readable
 * in Explorer — and the id is what actually identifies the board, so renaming
 * a board renames its file without ever breaking a reference.
 */
export function boardFileName(id: BoardId, title: string): string {
  return `${slugify(title)}-${id}${BOARD_EXT}`;
}

export function slugify(title: string): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s.length > 0 ? s : 'board';
}

/** Recover the board id from a filename written by boardFileName. */
export function boardIdFromFileName(name: string): BoardId | null {
  if (!name.endsWith(BOARD_EXT)) return null;
  const stem = name.slice(0, -BOARD_EXT.length);
  const dash = stem.lastIndexOf('-');
  if (dash < 0) return null;
  const id = stem.slice(dash + 1);
  return id.length > 0 ? id : null;
}
