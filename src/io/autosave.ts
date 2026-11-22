/**
 * Autosave and crash recovery.
 *
 * Owned by the director. The rules here are about not losing work:
 *
 *  - Save after a pause in editing, not on every keystroke. Writing a 5MB
 *    board on every stroke would stall the app and hammer the disk.
 *  - Never save mid-gesture. A save during a drag writes a half-finished
 *    position and competes with the frame budget.
 *  - Journal between saves. The debounce window is a hole: edits made in it
 *    exist only in memory. The journal is a cheap append that closes it, so a
 *    crash costs at most the journal interval rather than everything since the
 *    last real save.
 *  - Never lose work on exit. A close with a pending save flushes first.
 *  - A failed save must be loud and must retry. Silently failing to save is
 *    the worst possible behaviour, so failures surface and back off rather
 *    than giving up quietly.
 */

import type { BoardId, Doc, Transaction } from '@/core/types';
import type { Store } from '@/core/store';
import { getStoreInternals } from '@/core/store';
import type { BoardFs } from '@/io/fs';
import { BoardFsError } from '@/io/fs';

/** Quiet period after the last edit before a real save. */
export const SAVE_DEBOUNCE_MS = 800;
/** Journal cadence while edits keep arriving, so the gap is never unbounded. */
export const JOURNAL_INTERVAL_MS = 2500;
/** Backoff schedule after a failed save. */
export const RETRY_DELAYS_MS = [1000, 4000, 15000];

export type SaveState =
  | { status: 'idle'; savedAt: number | null }
  | { status: 'dirty' }
  | { status: 'saving' }
  | { status: 'saved'; savedAt: number }
  | { status: 'error'; error: BoardFsError; willRetryInMs: number | null };

export interface AutosaveOpts {
  store: Store;
  fs: BoardFs;
  /** True while a pointer gesture is in flight; saving waits for it to end. */
  isBusy?: () => boolean;
  onState?: (state: SaveState) => void;
  /** Injectable for tests. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
}

export interface Autosave {
  readonly state: SaveState;
  /** Mark the document dirty; called from the store subscription. */
  touch(): void;
  /** Save right now, bypassing the debounce. Resolves when written. */
  flush(): Promise<void>;
  /** Stop watching. Does NOT flush — call flush() first if you need to. */
  dispose(): void;
}

export function createAutosave(opts: AutosaveOpts): Autosave {
  const { store, fs } = opts;
  const setTimer = opts.setTimer ?? ((fn, ms) => window.setTimeout(fn, ms) as unknown as number);
  const clearTimer = opts.clearTimer ?? ((h) => window.clearTimeout(h));
  const isBusy = opts.isBusy ?? ((): boolean => false);

  let state: SaveState = { status: 'idle', savedAt: null };
  let saveTimer: number | null = null;
  let journalTimer: number | null = null;
  let inFlight: Promise<void> | null = null;
  let dirty = false;
  let retryIndex = 0;
  let revision: string | undefined;
  let disposed = false;

  const setState = (next: SaveState): void => {
    state = next;
    opts.onState?.(next);
  };

  const cancel = (handle: number | null): null => {
    if (handle !== null) clearTimer(handle);
    return null;
  };

  function scheduleSave(delay: number): void {
    saveTimer = cancel(saveTimer);
    if (disposed) return;
    saveTimer = setTimer(() => {
      saveTimer = null;
      void runSave();
    }, delay);
  }

  function scheduleJournal(): void {
    if (journalTimer !== null || disposed) return;
    journalTimer = setTimer(() => {
      journalTimer = null;
      if (!dirty) return;
      // Fire and forget: the journal is a safety net, and waiting on it would
      // put disk latency in the editing path.
      void fs.writeJournal(store.doc.id, snapshot()).catch(() => undefined);
    }, JOURNAL_INTERVAL_MS);
  }

  /**
   * A structural copy, so a save in flight cannot be mutated underneath it by
   * continued editing. structuredClone is used rather than JSON round-tripping
   * because it is faster and a Doc is plain data by contract (io/format.ts).
   */
  function snapshot(): Doc {
    return structuredClone(store.doc) as Doc;
  }

  async function runSave(): Promise<void> {
    if (disposed) return;
    if (inFlight) return inFlight; // coalesce; the trailing edit re-triggers below

    // Never write mid-gesture — the document is in an intermediate state and
    // the main thread is busy.
    if (isBusy()) {
      scheduleSave(200);
      return;
    }
    if (!dirty) return;

    const doc = snapshot();
    dirty = false;
    setState({ status: 'saving' });

    inFlight = (async () => {
      try {
        const result = await fs.save(doc, revision);
        revision = result.revision;
        retryIndex = 0;
        await fs.clearJournal(doc.id).catch(() => undefined);
        setState({ status: 'saved', savedAt: result.savedAt });
      } catch (err) {
        // The edits are still in memory and still unsaved.
        dirty = true;
        const error =
          err instanceof BoardFsError ? err : new BoardFsError('unknown', String((err as Error)?.message ?? err));

        // A conflict must not be retried blindly — retrying would overwrite
        // whatever the other writer did. Surface it and let the user choose.
        if (error.kind === 'conflict') {
          setState({ status: 'error', error, willRetryInMs: null });
          return;
        }
        const delay = RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)] as number;
        retryIndex += 1;
        setState({ status: 'error', error, willRetryInMs: delay });
        // Keep the journal: it is now the only durable copy of these edits.
        await fs.writeJournal(doc.id, doc).catch(() => undefined);
        scheduleSave(delay);
      } finally {
        inFlight = null;
      }
    })();

    await inFlight;
    // An edit that arrived while we were writing needs another pass.
    if (dirty && !disposed) scheduleSave(SAVE_DEBOUNCE_MS);
  }

  const unsubscribe = store.subscribe((tx) => {
    // Moving the camera is not editing. setCamera emits an ephemeral
    // transaction, and without this guard merely panning around a board --
    // or presenting it, which flies the camera between frames -- marks it
    // dirty, re-saves it, and regenerates its thumbnail. Looking at a board
    // should not rewrite it.
    if (isEphemeralTx(tx)) return;
    touch();
  });

  function isEphemeralTx(tx: Transaction): boolean {
    try {
      if (getStoreInternals(store).isEphemeral(tx)) return true;
    } catch {
      // A host-supplied Store need not come from createStore; fall through to
      // the patch-shape check below rather than throwing on every edit.
    }
    // Belt and braces: a transaction that only moves the camera is never an
    // edit, however it was produced.
    return tx.patches.length > 0 && tx.patches.every((p) => p.op === 'camera');
  }

  function touch(): void {
    if (disposed) return;
    dirty = true;
    if (state.status !== 'saving') setState({ status: 'dirty' });
    scheduleSave(SAVE_DEBOUNCE_MS);
    scheduleJournal();
  }

  // Losing work because a window closed is inexcusable, so flush on the way
  // out. visibilitychange fires reliably on close and on backgrounding, which
  // beforeunload does not on every platform.
  const onHide = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && dirty) {
      void fs.writeJournal(store.doc.id, snapshot()).catch(() => undefined);
      void runSave();
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onHide);
  }

  return {
    get state() {
      return state;
    },
    touch,
    async flush() {
      saveTimer = cancel(saveTimer);
      if (!dirty && !inFlight) return;
      dirty = true;
      await runSave();
    },
    dispose() {
      disposed = true;
      saveTimer = cancel(saveTimer);
      journalTimer = cancel(journalTimer);
      unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onHide);
        window.removeEventListener('pagehide', onHide);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Crash recovery
// ---------------------------------------------------------------------------

export interface RecoveryOffer {
  /** The unsaved version found in the journal. */
  doc: Doc;
  /** When it was journalled. */
  at: number;
  /** When the saved board was last written, for "you'd lose N minutes". */
  savedAt: number;
}

/**
 * Check whether a board has unsaved work from a previous session.
 *
 * Returns an offer only when the journal is genuinely NEWER than the saved
 * file. A journal that merely exists is not evidence of a crash — it may be
 * left over from a clean save whose cleanup failed — and prompting about work
 * the user already has would train them to dismiss the prompt.
 */
export async function checkRecovery(fs: BoardFs, id: BoardId, savedAt: number): Promise<RecoveryOffer | null> {
  const journal = await fs.readJournal(id).catch(() => null);
  if (!journal) return null;
  // One second of slack: the journal and the save race on a clean exit.
  if (journal.at <= savedAt + 1000) {
    await fs.clearJournal(id).catch(() => undefined);
    return null;
  }
  return { doc: journal.doc, at: journal.at, savedAt };
}

/** Human phrasing for the recovery prompt. */
export function describeRecovery(offer: RecoveryOffer, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((offer.at - offer.savedAt) / 60000));
  const ago = Math.max(1, Math.round((now - offer.at) / 60000));
  return `Slate closed with about ${minutes} minute${minutes === 1 ? '' : 's'} of unsaved changes, from ${ago} minute${ago === 1 ? '' : 's'} ago. Recover them?`;
}
