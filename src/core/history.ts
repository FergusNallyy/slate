/**
 * Undo / redo.
 *
 * STUB. Owned by the `state` agent. Signatures frozen.
 *
 * Patch-based, not snapshot-based: a 2,000-shape tidy must cost one small
 * transaction, not two copies of the document.
 *
 * Coalescing rule: a new transaction merges into the top of the stack when it
 * shares a non-null coalesceKey AND lands inside COALESCE_MS. That is what makes
 * a drag one undo step and two separate drags two.
 */

import type { Store } from '@/core/store';
import { getStoreInternals } from '@/core/store';
import type { Patch, Transaction } from '@/core/types';

export const COALESCE_MS = 500;

export interface History {
  canUndo(): boolean;
  canRedo(): boolean;
  /** Label of the next undo/redo, for menu text. Null when unavailable. */
  undoLabel(): string | null;
  redoLabel(): string | null;

  undo(): void;
  redo(): void;
  clear(): void;

  /** Record a committed transaction. Called by the store, not by tools. */
  push(tx: Transaction): void;

  /**
   * Everything inside `fn` becomes exactly one undo entry, regardless of how
   * many transactions it runs. Tidy and multi-step tool gestures use this.
   */
  batch<T>(label: string, fn: () => T): T;

  /** Nothing inside `fn` is recorded at all. */
  ignore<T>(fn: () => T): T;

  subscribe(fn: () => void): () => void;
}

interface HistoryEntry {
  label: string;
  patches: Patch[];
  coalesceKey: string | null;
  at: number;
}

export function createHistory(store: Store, limit = 500): History {
  const internals = getStoreInternals(store);

  let undoStack: HistoryEntry[] = [];
  let redoStack: HistoryEntry[] = [];

  // True while undo()/redo() is applying patches through the store, so the
  // resulting notification isn't mistaken for a new user transaction.
  let applyingHistory = false;
  let ignoreDepth = 0;
  let batchDepth = 0;
  let batchEntry: HistoryEntry | null = null;

  const listeners = new Set<() => void>();

  function notify(): void {
    for (const fn of Array.from(listeners)) fn();
  }

  function pushEntry(entry: HistoryEntry): void {
    redoStack = [];
    const top = undoStack[undoStack.length - 1];
    if (
      top &&
      entry.coalesceKey !== null &&
      top.coalesceKey === entry.coalesceKey &&
      entry.at - top.at <= COALESCE_MS
    ) {
      top.patches.push(...entry.patches);
      top.at = entry.at;
      top.label = entry.label;
    } else {
      undoStack.push(entry);
      if (undoStack.length > limit) undoStack.shift();
    }
    notify();
  }

  function push(tx: Transaction): void {
    if (tx.patches.length === 0) return;
    pushEntry({ label: tx.label, patches: [...tx.patches], coalesceKey: tx.coalesceKey, at: tx.at });
  }

  // Auto-record every non-ephemeral transaction the store commits. This is
  // what makes store.transact() undoable without tools ever touching history
  // directly — see the `push` doc comment above.
  store.subscribe((tx) => {
    if (applyingHistory) return;
    if (ignoreDepth > 0) return;
    if (internals.isEphemeral(tx)) return;
    if (tx.patches.length === 0) return;
    if (batchDepth > 0 && batchEntry) {
      batchEntry.patches.push(...tx.patches);
      batchEntry.at = tx.at;
      return;
    }
    pushEntry({ label: tx.label, patches: [...tx.patches], coalesceKey: tx.coalesceKey, at: tx.at });
  });

  internals.onReset(() => {
    undoStack = [];
    redoStack = [];
    notify();
  });

  function canUndo(): boolean {
    return undoStack.length > 0;
  }

  function canRedo(): boolean {
    return redoStack.length > 0;
  }

  function undoLabel(): string | null {
    const top = undoStack[undoStack.length - 1];
    return top ? top.label : null;
  }

  function redoLabel(): string | null {
    const top = redoStack[redoStack.length - 1];
    return top ? top.label : null;
  }

  function undo(): void {
    const entry = undoStack.pop();
    if (!entry) return;
    applyingHistory = true;
    try {
      store.applyPatches(entry.patches, true);
    } finally {
      applyingHistory = false;
    }
    redoStack.push(entry);
    notify();
  }

  function redo(): void {
    const entry = redoStack.pop();
    if (!entry) return;
    applyingHistory = true;
    try {
      store.applyPatches(entry.patches, false);
    } finally {
      applyingHistory = false;
    }
    undoStack.push(entry);
    notify();
  }

  function clear(): void {
    undoStack = [];
    redoStack = [];
    notify();
  }

  function batch<T>(label: string, fn: () => T): T {
    const outermost = batchDepth === 0;
    if (outermost) batchEntry = { label, patches: [], coalesceKey: null, at: Date.now() };
    batchDepth += 1;
    try {
      return fn();
    } finally {
      batchDepth -= 1;
      if (batchDepth === 0) {
        const entry = batchEntry as HistoryEntry;
        batchEntry = null;
        if (entry.patches.length > 0) pushEntry(entry);
      }
    }
  }

  function ignore<T>(fn: () => T): T {
    ignoreDepth += 1;
    try {
      return fn();
    } finally {
      ignoreDepth -= 1;
    }
  }

  function subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    canUndo,
    canRedo,
    undoLabel,
    redoLabel,
    undo,
    redo,
    clear,
    push,
    batch,
    ignore,
    subscribe,
  };
}
