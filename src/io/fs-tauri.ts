/**
 * BoardFs backed by real files in Documents\Whiteboards.
 *
 * Owned by the director, because every bug in here costs someone their work.
 *
 * Three properties this implementation is built around:
 *
 * 1. WRITES ARE ATOMIC. Saving goes through the Rust `atomic_write` command:
 *    temp file, fsync, rename over the target. Overwriting in place would mean
 *    a crash mid-save leaves a truncated board, which is a total loss. The
 *    fsync matters as much as the rename — without it the rename can land
 *    before the bytes do.
 *
 * 2. DELETES ARE RECOVERABLE. `trash` moves a board into `.trash`. Only
 *    `purge` actually removes bytes, and the UI confirms it by name.
 *
 * 3. THE INDEX IS A CACHE, NOT THE TRUTH. `.library.json` makes the gallery
 *    fast, but the board FILES are authoritative. If the index is missing,
 *    stale or corrupt, `list()` rebuilds it by scanning the folder — so a
 *    board copied in from elsewhere, or a lost index, never loses boards.
 */

import { invoke } from '@tauri-apps/api/core';
import {
  exists,
  mkdir,
  readDir,
  readFile,
  readTextFile,
  remove,
  rename,
  stat,
  writeFile,
} from '@tauri-apps/plugin-fs';
import { convertFileSrc } from '@tauri-apps/api/core';

import type { BoardId, BoardMeta, Doc } from '@/core/types';
import {
  ASSETS_DIR,
  BOARD_EXT,
  BoardFsError,
  JOURNAL_DIR,
  LIBRARY_INDEX,
  THUMBS_DIR,
  TRASH_DIR,
  boardFileName,
  boardIdFromFileName,
  type BoardFs,
  type BoardFsErrorKind,
} from '@/io/fs';
import { metaForDoc, parseBoard, serialiseBoard } from '@/io/format';
import { createEmptyDoc } from '@/core/store';
import { createBoardId } from '@/core/ids';

/** Map a raw filesystem error onto something the UI can phrase usefully. */
function classify(err: unknown): BoardFsErrorKind {
  const m = String((err as Error)?.message ?? err).toLowerCase();
  if (m.includes('not found') || m.includes('no such') || m.includes('cannot find')) return 'not-found';
  if (m.includes('denied') || m.includes('permission') || m.includes('forbidden')) return 'permission';
  if (m.includes('space') || m.includes('full')) return 'disk-full';
  if (m.includes('outside the board library')) return 'permission';
  return 'unknown';
}

function wrap(err: unknown, message: string, id: BoardId | null = null): BoardFsError {
  return new BoardFsError(classify(err), `${message}: ${String((err as Error)?.message ?? err)}`, id);
}

interface IndexFile {
  version: 1;
  boards: BoardMeta[];
}

export function createTauriBoardFs(): BoardFs {
  /** Absolute path to the library, resolved once by the Rust side. */
  let root: string | null = null;
  /** In-memory index, written back lazily. */
  let index: Map<BoardId, BoardMeta> | null = null;
  /** Last revision we wrote per board, for conflict detection. */
  const revisions = new Map<BoardId, string>();

  async function dir(): Promise<string> {
    if (root === null) root = await invoke<string>('library_dir');
    return root;
  }

  const join = (...parts: string[]): string => parts.join('\\');

  async function indexPath(): Promise<string> {
    return join(await dir(), LIBRARY_INDEX);
  }

  async function writeIndex(): Promise<void> {
    if (!index) return;
    const payload: IndexFile = { version: 1, boards: Array.from(index.values()) };
    try {
      await invoke('atomic_write', { path: await indexPath(), contents: JSON.stringify(payload, null, 2) });
    } catch {
      // The index is a cache. Failing to write it must never fail a save —
      // list() can rebuild it from the folder.
    }
  }

  /**
   * Scan the folder for board files. This is the fallback that makes the
   * index disposable: it reads just enough of each file to build a row.
   */
  async function scan(): Promise<Map<BoardId, BoardMeta>> {
    const base = await dir();
    const out = new Map<BoardId, BoardMeta>();
    let entries: { name: string; isFile: boolean }[] = [];
    try {
      entries = (await readDir(base)) as unknown as { name: string; isFile: boolean }[];
    } catch (err) {
      throw wrap(err, 'could not read the board library');
    }

    for (const entry of entries) {
      if (!entry.name.endsWith(BOARD_EXT)) continue;
      const id = boardIdFromFileName(entry.name);
      if (!id) continue;
      const file = join(base, entry.name);
      try {
        const text = await readTextFile(file);
        const { doc } = parseBoard(text);
        const st = await stat(file).catch(() => null);
        out.set(doc.id, {
          ...metaForDoc(doc, entry.name),
          modifiedAt: st?.mtime ? new Date(st.mtime).getTime() : doc.modifiedAt,
        });
      } catch {
        // A corrupt or unreadable board still appears, flagged, so the user
        // can see that it exists rather than wondering where it went.
        out.set(id, {
          id,
          title: `${entry.name} (unreadable)`,
          file: entry.name,
          createdAt: 0,
          modifiedAt: 0,
          tags: ['unreadable'],
          favourite: false,
          thumb: null,
        });
      }
    }
    return out;
  }

  async function loadIndex(): Promise<Map<BoardId, BoardMeta>> {
    if (index) return index;
    const path = await indexPath();
    try {
      if (await exists(path)) {
        const raw = JSON.parse(await readTextFile(path)) as IndexFile;
        if (Array.isArray(raw?.boards)) {
          const m = new Map<BoardId, BoardMeta>();
          for (const b of raw.boards) if (b && typeof b.id === 'string') m.set(b.id, b);
          // Cross-check against the folder: a board added or deleted outside
          // the app (Explorer, a sync client) must not be invisible or ghosted.
          const onDisk = await scan();
          for (const id of Array.from(m.keys())) if (!onDisk.has(id)) m.delete(id);
          for (const [id, meta] of onDisk) if (!m.has(id)) m.set(id, meta);
          index = m;
          return index;
        }
      }
    } catch {
      // fall through to a full scan
    }
    index = await scan();
    await writeIndex();
    return index;
  }

  async function fileFor(id: BoardId): Promise<string> {
    const idx = await loadIndex();
    const meta = idx.get(id);
    if (!meta) throw new BoardFsError('not-found', `no board "${id}"`, id);
    return join(await dir(), meta.file);
  }

  async function ensureSub(name: string): Promise<string> {
    const p = join(await dir(), name);
    if (!(await exists(p))) await mkdir(p, { recursive: true }).catch(() => undefined);
    return p;
  }

  return {
    describe() {
      return root ?? 'Documents\\Whiteboards';
    },

    async init() {
      await dir();
      await loadIndex();
    },

    async list() {
      const idx = await loadIndex();
      return Array.from(idx.values()).sort((a, b) => b.modifiedAt - a.modifiedAt);
    },

    async load(id) {
      const path = await fileFor(id);
      let text: string;
      try {
        text = await readTextFile(path);
      } catch (err) {
        throw wrap(err, `could not read board "${id}"`, id);
      }
      try {
        const { doc } = parseBoard(text);
        const rev = await invoke<string>('file_revision', { path }).catch(() => '');
        if (rev) revisions.set(id, rev);
        return doc;
      } catch (err) {
        throw new BoardFsError('corrupt', `board "${id}" could not be parsed: ${String(err)}`, id);
      }
    },

    async save(doc, expectedRevision) {
      const idx = await loadIndex();
      const existing = idx.get(doc.id);
      const fileName = existing?.file ?? boardFileName(doc.id, doc.title);
      const path = join(await dir(), fileName);

      // Conflict check: if the file on disk is not the revision we last saw,
      // something else changed it and overwriting would silently discard that.
      if (expectedRevision !== undefined && (await exists(path))) {
        const current = await invoke<string>('file_revision', { path }).catch(() => '');
        if (current && current !== expectedRevision) {
          throw new BoardFsError(
            'conflict',
            `"${doc.title}" changed on disk since it was opened; saving would overwrite that`,
            doc.id
          );
        }
      }

      const payload = serialiseBoard({ ...doc, modifiedAt: Date.now() });
      let bytes = 0;
      try {
        bytes = await invoke<number>('atomic_write', { path, contents: payload });
      } catch (err) {
        throw wrap(err, `could not save "${doc.title}"`, doc.id);
      }

      const revision = await invoke<string>('file_revision', { path }).catch(() => String(Date.now()));
      revisions.set(doc.id, revision);

      const savedAt = Date.now();
      idx.set(doc.id, {
        ...(existing ?? metaForDoc(doc, fileName)),
        title: doc.title,
        file: fileName,
        modifiedAt: savedAt,
      });
      await writeIndex();

      return { revision, savedAt, bytes };
    },

    async create(title, doc) {
      const base = doc ?? createEmptyDoc(title);
      const fresh: Doc = { ...base, id: base.id || createBoardId(), title, createdAt: Date.now(), modifiedAt: Date.now() };
      await this.save(fresh);
      const idx = await loadIndex();
      const meta = idx.get(fresh.id);
      if (!meta) throw new BoardFsError('unknown', 'board vanished immediately after being created', fresh.id);
      return meta;
    },

    async rename(id, title) {
      const idx = await loadIndex();
      const meta = idx.get(id);
      if (!meta) throw new BoardFsError('not-found', `no board "${id}"`, id);

      const doc = await this.load(id);
      const nextName = boardFileName(id, title);
      const base = await dir();

      // Rewrite the contents first, then move the file. If the rename fails
      // the title is still saved, which is a far better failure than a board
      // whose file name and contents disagree.
      await this.save({ ...doc, title });
      if (nextName !== meta.file) {
        try {
          await rename(join(base, meta.file), join(base, nextName));
          meta.file = nextName;
        } catch {
          // Keep the old filename; it is cosmetic.
        }
      }
      meta.title = title;
      idx.set(id, meta);
      await writeIndex();
    },

    async duplicate(id) {
      const doc = await this.load(id);
      const copy: Doc = { ...doc, id: createBoardId(), title: `${doc.title} copy`, createdAt: Date.now() };
      return this.create(copy.title, copy);
    },

    async trash(id) {
      const idx = await loadIndex();
      const meta = idx.get(id);
      if (!meta) throw new BoardFsError('not-found', `no board "${id}"`, id);
      const base = await dir();
      const trashDir = await ensureSub(TRASH_DIR);
      try {
        await rename(join(base, meta.file), join(trashDir, meta.file));
      } catch (err) {
        throw wrap(err, `could not move "${meta.title}" to the trash`, id);
      }
      idx.delete(id);
      await writeIndex();
    },

    async listTrash() {
      const trashDir = await ensureSub(TRASH_DIR);
      const out: BoardMeta[] = [];
      let entries: { name: string }[] = [];
      try {
        entries = (await readDir(trashDir)) as unknown as { name: string }[];
      } catch {
        return out;
      }
      for (const e of entries) {
        if (!e.name.endsWith(BOARD_EXT)) continue;
        const id = boardIdFromFileName(e.name);
        if (!id) continue;
        try {
          const { doc } = parseBoard(await readTextFile(join(trashDir, e.name)));
          out.push(metaForDoc(doc, e.name));
        } catch {
          out.push({
            id,
            title: e.name,
            file: e.name,
            createdAt: 0,
            modifiedAt: 0,
            tags: [],
            favourite: false,
            thumb: null,
          });
        }
      }
      return out.sort((a, b) => b.modifiedAt - a.modifiedAt);
    },

    async restore(id) {
      const base = await dir();
      const trashDir = await ensureSub(TRASH_DIR);
      const trashed = await this.listTrash();
      const meta = trashed.find((m) => m.id === id);
      if (!meta) throw new BoardFsError('not-found', `"${id}" is not in the trash`, id);
      try {
        await rename(join(trashDir, meta.file), join(base, meta.file));
      } catch (err) {
        throw wrap(err, `could not restore "${meta.title}"`, id);
      }
      index = null; // force a rescan so the board reappears
      await loadIndex();
    },

    async purge(id) {
      const trashDir = await ensureSub(TRASH_DIR);
      const trashed = await this.listTrash();
      const meta = trashed.find((m) => m.id === id);
      if (!meta) throw new BoardFsError('not-found', `"${id}" is not in the trash`, id);
      try {
        await remove(join(trashDir, meta.file));
      } catch (err) {
        throw wrap(err, `could not delete "${meta.title}"`, id);
      }
    },

    async thumbUrl(id) {
      const thumbs = await ensureSub(THUMBS_DIR);
      for (const ext of ['webp', 'png']) {
        const p = join(thumbs, `${id}.${ext}`);
        if (await exists(p)) return convertFileSrc(p);
      }
      return null;
    },

    async writeThumb(id, png) {
      const thumbs = await ensureSub(THUMBS_DIR);
      const ext = png.type.includes('webp') ? 'webp' : 'png';
      const bytes = new Uint8Array(await png.arrayBuffer());
      try {
        await writeFile(join(thumbs, `${id}.${ext}`), bytes);
      } catch {
        // Decoration only; never fail a save because a thumbnail failed.
      }
    },

    async setTags(id, tags) {
      const idx = await loadIndex();
      const meta = idx.get(id);
      if (!meta) throw new BoardFsError('not-found', `no board "${id}"`, id);
      meta.tags = tags;
      await writeIndex();
    },

    async setFavourite(id, favourite) {
      const idx = await loadIndex();
      const meta = idx.get(id);
      if (!meta) throw new BoardFsError('not-found', `no board "${id}"`, id);
      meta.favourite = favourite;
      await writeIndex();
    },

    async writeJournal(id, doc) {
      const journal = await ensureSub(JOURNAL_DIR);
      try {
        await invoke('atomic_write', {
          path: join(journal, `${id}.json`),
          contents: JSON.stringify({ at: Date.now(), doc }),
        });
      } catch {
        // Best effort. A failed journal write must not interrupt editing.
      }
    },

    async readJournal(id) {
      const journal = await ensureSub(JOURNAL_DIR);
      const p = join(journal, `${id}.json`);
      try {
        if (!(await exists(p))) return null;
        const raw = JSON.parse(await readTextFile(p)) as { at: number; doc: unknown };
        const { doc } = parseBoard(JSON.stringify(raw.doc));
        return { doc, at: raw.at };
      } catch {
        return null;
      }
    },

    async clearJournal(id) {
      const journal = await ensureSub(JOURNAL_DIR);
      const p = join(journal, `${id}.json`);
      try {
        if (await exists(p)) await remove(p);
      } catch {
        /* nothing to do */
      }
    },
  };
}

/** Asset bytes live beside the boards, so a library folder is self-contained. */
export function createTauriAssetSink(): { write: (id: string, ext: string, bytes: Uint8Array) => Promise<void>; read: (id: string, ext: string) => Promise<Uint8Array | null> } {
  let root: string | null = null;
  const dir = async (): Promise<string> => {
    if (root === null) root = `${await invoke<string>('library_dir')}\\${ASSETS_DIR}`;
    return root;
  };
  return {
    async write(id, ext, bytes) {
      await writeFile(`${await dir()}\\${id}.${ext}`, bytes);
    },
    async read(id, ext) {
      const p = `${await dir()}\\${id}.${ext}`;
      if (!(await exists(p))) return null;
      return readFile(p);
    },
  };
}

/** True when running inside the Tauri shell rather than a plain browser tab. */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}
