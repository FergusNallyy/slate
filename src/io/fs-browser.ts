/**
 * BoardFs backed by IndexedDB, for running Slate in a plain browser tab.
 *
 * This is the development and fallback implementation. It is deliberately a
 * faithful stand-in rather than a toy: same trash-not-delete behaviour, same
 * journal, same conflict token. Behaviour that only appears in one
 * implementation is behaviour that only gets tested in one implementation.
 *
 * What it cannot offer is the real guarantee: IndexedDB writes are
 * transactional per store, so there is no half-written record, but boards here
 * live in browser storage rather than as files you can see, back up or sync.
 * The Tauri build is the real one; see fs-tauri.ts.
 */

import type { BoardId, BoardMeta, Doc } from '@/core/types';
import { BoardFsError, boardFileName, type BoardFs } from '@/io/fs';
import { metaForDoc, parseBoard, serialiseBoard } from '@/io/format';
import { createEmptyDoc } from '@/core/store';
import { createBoardId } from '@/core/ids';

const DB_NAME = 'slate-boards';
const DB_VERSION = 1;
const BOARDS = 'boards';
const TRASH = 'trash';
const THUMBS = 'thumbs';
const JOURNAL = 'journal';

interface BoardRecord {
  id: BoardId;
  meta: BoardMeta;
  text: string;
  revision: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new BoardFsError('unsupported', 'this browser has no IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of [BOARDS, TRASH, THUMBS, JOURNAL]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new BoardFsError('unknown', `could not open the board database: ${req.error?.message}`));
  });
}

function tx<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new BoardFsError('unknown', `storage error: ${req.error?.message}`));
  });
}

export function createBrowserBoardFs(): BoardFs {
  let dbp: Promise<IDBDatabase> | null = null;
  const db = (): Promise<IDBDatabase> => (dbp ??= openDb());
  const urls = new Map<BoardId, string>();

  const read = async (store: string, id: BoardId): Promise<unknown> =>
    tx(await db(), store, 'readonly', (s) => s.get(id));

  const all = async (store: string): Promise<unknown[]> =>
    tx(await db(), store, 'readonly', (s) => s.getAll());

  const put = async (store: string, value: unknown): Promise<unknown> =>
    tx(await db(), store, 'readwrite', (s) => s.put(value as never));

  const del = async (store: string, id: BoardId): Promise<unknown> =>
    tx(await db(), store, 'readwrite', (s) => s.delete(id));

  async function record(id: BoardId): Promise<BoardRecord> {
    const r = (await read(BOARDS, id)) as BoardRecord | undefined;
    if (!r) throw new BoardFsError('not-found', `no board "${id}"`, id);
    return r;
  }

  return {
    describe() {
      return 'Browser storage (development)';
    },

    async init() {
      await db();
    },

    async list() {
      const rows = (await all(BOARDS)) as BoardRecord[];
      return rows.map((r) => r.meta).sort((a, b) => b.modifiedAt - a.modifiedAt);
    },

    async load(id) {
      const r = await record(id);
      try {
        return parseBoard(r.text).doc;
      } catch (err) {
        throw new BoardFsError('corrupt', `board "${id}" could not be parsed: ${String(err)}`, id);
      }
    },

    async save(doc, expectedRevision) {
      const prev = (await read(BOARDS, doc.id)) as BoardRecord | undefined;
      if (expectedRevision !== undefined && prev && prev.revision !== expectedRevision) {
        throw new BoardFsError(
          'conflict',
          `"${doc.title}" changed in another tab since it was opened`,
          doc.id
        );
      }
      const savedAt = Date.now();
      const text = serialiseBoard({ ...doc, modifiedAt: savedAt });
      const revision = `${savedAt}-${text.length}`;
      const file = prev?.meta.file ?? boardFileName(doc.id, doc.title);
      const meta: BoardMeta = {
        ...(prev?.meta ?? metaForDoc(doc, file)),
        title: doc.title,
        file,
        modifiedAt: savedAt,
      };
      await put(BOARDS, { id: doc.id, meta, text, revision } satisfies BoardRecord);
      return { revision, savedAt, bytes: text.length };
    },

    async create(title, doc) {
      const base = doc ?? createEmptyDoc(title);
      const fresh: Doc = {
        ...base,
        id: base.id || createBoardId(),
        title,
        createdAt: Date.now(),
        modifiedAt: Date.now(),
      };
      await this.save(fresh);
      return (await record(fresh.id)).meta;
    },

    async rename(id, title) {
      const doc = await this.load(id);
      await this.save({ ...doc, title });
    },

    async duplicate(id) {
      const doc = await this.load(id);
      return this.create(`${doc.title} copy`, { ...doc, id: createBoardId(), createdAt: Date.now() });
    },

    async trash(id) {
      const r = await record(id);
      await put(TRASH, r);
      await del(BOARDS, id);
    },

    async listTrash() {
      const rows = (await all(TRASH)) as BoardRecord[];
      return rows.map((r) => r.meta).sort((a, b) => b.modifiedAt - a.modifiedAt);
    },

    async restore(id) {
      const r = (await read(TRASH, id)) as BoardRecord | undefined;
      if (!r) throw new BoardFsError('not-found', `"${id}" is not in the trash`, id);
      await put(BOARDS, r);
      await del(TRASH, id);
    },

    async purge(id) {
      await del(TRASH, id);
    },

    async thumbUrl(id) {
      const row = (await read(THUMBS, id)) as { id: BoardId; blob: Blob } | undefined;
      if (!row) return null;
      // Revoke the previous URL for this board, or a long session leaks one
      // object URL per thumbnail refresh.
      const old = urls.get(id);
      if (old) URL.revokeObjectURL(old);
      const url = URL.createObjectURL(row.blob);
      urls.set(id, url);
      return url;
    },

    async writeThumb(id, png) {
      await put(THUMBS, { id, blob: png, at: Date.now() });
    },

    async setTags(id, tags) {
      const r = await record(id);
      r.meta.tags = tags;
      await put(BOARDS, r);
    },

    async setFavourite(id, favourite) {
      const r = await record(id);
      r.meta.favourite = favourite;
      await put(BOARDS, r);
    },

    async writeJournal(id, doc) {
      await put(JOURNAL, { id, at: Date.now(), text: serialiseBoard(doc) });
    },

    async readJournal(id) {
      const row = (await read(JOURNAL, id)) as { id: BoardId; at: number; text: string } | undefined;
      if (!row) return null;
      try {
        return { doc: parseBoard(row.text).doc, at: row.at };
      } catch {
        return null;
      }
    },

    async clearJournal(id) {
      await del(JOURNAL, id);
    },
  };
}
