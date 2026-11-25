/**
 * Board file format — schema version, validation and migrations.
 *
 * Owned by the director, because getting this wrong loses people's work.
 *
 * Three rules this module exists to enforce:
 *
 * 1. A Doc IS PLAIN JSON. No Map, no Set, no class instance, no cyclic
 *    reference, no undefined-as-a-value, anywhere in document state. The whole
 *    persistence story — here, and a host app that serialises Docs over HTTP
 *    (see INTEGRATION-ai-studio.md) — assumes it. A future shape field holding
 *    a Map would break saving silently, so `assertPlainJson` is a real runtime
 *    check and there is a test that would fail if someone introduced one.
 *
 * 2. Reading never trusts the file. A board on disk may have been written by
 *    an older version, hand-edited, truncated by a crash, or synced badly.
 *    `parseBoard` validates and repairs rather than letting a malformed shape
 *    reach the renderer, where it would throw on every frame.
 *
 * 3. Migrations are a chain, never a rewrite. Each step moves one version
 *    forward and is individually tested, so a v1 board still opens years from
 *    now without anyone re-deriving what v1 meant.
 */

import {
  DOC_VERSION,
  type BackgroundStyle,
  type BoardId,
  type Camera,
  type Doc,
  type Page,
  type Shape,
  type ShapeId,
} from '@/core/types';
import { createBoardId, createPageId, generateNIndicesBetween, indexBetween, isValidIndex } from '@/core/ids';

/**
 * Bumped only when a migration is added. Keep in step with DOC_VERSION.
 *
 * v2 = length-prefixed fractional indices (core/ids.ts). The Math.max keeps
 * this correct even if core/types.ts DOC_VERSION lags behind; DOC_VERSION
 * should be bumped to 2 there too.
 */
export const CURRENT_VERSION = Math.max(DOC_VERSION, 2);

export interface ParseReport {
  doc: Doc;
  /** Version the file was written at, before migration. */
  fromVersion: number;
  /** Non-fatal repairs, surfaced to the user as "opened with N repairs". */
  repairs: string[];
}

export class FormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormatError';
  }
}

// ---------------------------------------------------------------------------
// Plain-JSON guard
// ---------------------------------------------------------------------------

/**
 * Throws if `value` contains anything that would not survive a JSON round-trip
 * unchanged. Used by tests and by save in development builds.
 *
 * Deliberately strict: `undefined` as an object value is allowed because
 * JSON.stringify drops such keys harmlessly, but a Map, Set, Date, function,
 * class instance, BigInt or cycle is an error, because each one either throws
 * or silently becomes `{}` on the way to disk.
 */
export function assertPlainJson(value: unknown, path = '$'): void {
  const seen = new Set<unknown>();

  const walk = (v: unknown, p: string): void => {
    if (v === null) return;
    const t = typeof v;
    if (t === 'string' || t === 'number' || t === 'boolean' || t === 'undefined') {
      if (t === 'number' && !Number.isFinite(v as number)) {
        throw new FormatError(`${p} is ${String(v)}; JSON cannot represent it`);
      }
      return;
    }
    if (t === 'bigint' || t === 'function' || t === 'symbol') {
      throw new FormatError(`${p} is a ${t}; a Doc must be plain JSON`);
    }
    if (seen.has(v)) throw new FormatError(`${p} is a cyclic reference; a Doc must be plain JSON`);
    seen.add(v);

    if (Array.isArray(v)) {
      v.forEach((item, i) => walk(item, `${p}[${i}]`));
      seen.delete(v);
      return;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) {
      const name = (v as object).constructor?.name ?? 'unknown';
      throw new FormatError(`${p} is a ${name} instance; a Doc must be plain JSON`);
    }
    for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
      walk(item, `${p}.${k}`);
    }
    seen.delete(v);
  };

  walk(value, path);
}

// ---------------------------------------------------------------------------
// Serialise
// ---------------------------------------------------------------------------

export function serialiseBoard(doc: Doc): string {
  if (import.meta.env?.DEV) assertPlainJson(doc, 'doc');
  return JSON.stringify({ ...doc, version: CURRENT_VERSION }, null, 2);
}

// ---------------------------------------------------------------------------
// Parse + repair
// ---------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const num = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);

const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);

export function defaultCamera(): Camera {
  return { cx: 0, cy: 0, mantissa: 1, decade: 0 };
}

export function defaultBackground(): BackgroundStyle {
  return { kind: 'dots', step: 20, contrast: 0.5 };
}

function repairCamera(v: unknown): Camera {
  if (!isObj(v)) return defaultCamera();
  const mantissa = num(v.mantissa, 1);
  return {
    cx: num(v.cx, 0),
    cy: num(v.cy, 0),
    // A mantissa outside [1,10) means the file was not renormalised; clamping
    // is safer than trusting it, since scaleOf multiplies it by 10^decade.
    mantissa: mantissa >= 1 && mantissa < 10 ? mantissa : 1,
    decade: Math.round(num(v.decade, 0)),
  };
}

function repairBackground(v: unknown): BackgroundStyle {
  if (!isObj(v)) return defaultBackground();
  const kind = str(v.kind, 'dots');
  const valid = ['none', 'grid', 'dots', 'lines', 'iso'];
  return {
    kind: (valid.includes(kind) ? kind : 'dots') as BackgroundStyle['kind'],
    step: Math.max(num(v.step, 20), 0.0001),
    contrast: Math.min(Math.max(num(v.contrast, 0.5), 0), 1),
  };
}

const SHAPE_TYPES = new Set(['geo', 'draw', 'text', 'note', 'image', 'line', 'arrow', 'frame', 'group']);

/**
 * Validate one shape. Returns null to DROP it — only when it is unusable, i.e.
 * no id or an unrecognised type. Everything else is repaired, because dropping
 * a shape loses work and a wrong colour does not.
 */
function repairShape(v: unknown, repairs: string[]): Shape | null {
  if (!isObj(v)) {
    repairs.push('dropped a non-object shape');
    return null;
  }
  const id = typeof v.id === 'string' ? v.id : null;
  const type = typeof v.type === 'string' ? v.type : null;
  if (!id || !type || !SHAPE_TYPES.has(type)) {
    repairs.push(`dropped a shape with id=${String(v.id)} type=${String(v.type)}`);
    return null;
  }
  const s = v as unknown as Shape;
  const fixed = {
    ...s,
    id,
    parent: typeof v.parent === 'string' ? (v.parent as ShapeId) : null,
    index: str(v.index, 'a1'),
    x: num(v.x, 0),
    y: num(v.y, 0),
    w: Math.max(num(v.w, 1), 0),
    h: Math.max(num(v.h, 1), 0),
    rotation: num(v.rotation, 0),
    opacity: Math.min(Math.max(num(v.opacity, 1), 0), 1),
    locked: bool(v.locked, false),
    hidden: bool(v.hidden, false),
  } as Shape;
  return fixed;
}

function repairPage(v: unknown, i: number, repairs: string[]): Page {
  const o = isObj(v) ? v : {};
  const shapes: Record<ShapeId, Shape> = {};
  const raw = isObj(o.shapes) ? o.shapes : {};
  for (const [key, value] of Object.entries(raw)) {
    const shape = repairShape(value, repairs);
    if (!shape) continue;
    // The record key is authoritative; a shape whose id disagrees with its key
    // would be unreachable through half the code paths.
    if (shape.id !== key) {
      repairs.push(`shape key "${key}" did not match its id "${shape.id}"`);
      shape.id = key;
    }
    shapes[key] = shape;
  }

  // A parent pointing at a missing shape orphans it invisibly; re-root it.
  for (const shape of Object.values(shapes)) {
    if (shape.parent !== null && !shapes[shape.parent]) {
      repairs.push(`re-rooted "${shape.id}" whose parent "${shape.parent}" was missing`);
      shape.parent = null;
    }
  }
  breakParentCycles(shapes, repairs);
  repairIndices(shapes, repairs);

  return {
    id: str(o.id, createPageId()),
    name: str(o.name, `Page ${i + 1}`),
    shapes,
    camera: repairCamera(o.camera),
    background: repairBackground(o.background),
  };
}

/** Sort key for a raw index: a missing/non-string index behaves like the old default. */
const rawKey = (v: unknown): string => (typeof v === 'string' ? v : 'a1');

const cmpKeyThenId = (a: { key: string; id: string }, b: { key: string; id: string }): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * Give every sibling group fresh, evenly spaced v2 keys that preserve the
 * group's CURRENT order exactly (plain string comparison of the old key, ties
 * broken by id). A group is only touched when `force` is set (migration) or it
 * is unsound: some key is not a valid v2 key, or two siblings share a key.
 * Sound groups are left byte-for-byte alone, which makes this idempotent.
 *
 * Returns id -> new index for the shapes that changed.
 */
function assignOrder(
  entries: { id: string; parent: string | null; index: unknown }[],
  force: boolean
): Map<string, string> {
  const groups = new Map<string | null, { id: string; key: string }[]>();
  for (const e of entries) {
    let g = groups.get(e.parent);
    if (!g) groups.set(e.parent, (g = []));
    g.push({ id: e.id, key: rawKey(e.index) });
  }
  const out = new Map<string, string>();
  for (const g of groups.values()) {
    g.sort(cmpKeyThenId);
    let need = force;
    for (let i = 0; !need && i < g.length; i += 1) {
      const cur = g[i] as { key: string };
      if (!isValidIndex(cur.key) || (i > 0 && (g[i - 1] as { key: string }).key === cur.key)) need = true;
    }
    if (!need) continue;
    const fresh = generateNIndicesBetween(null, null, g.length);
    for (let i = 0; i < g.length; i += 1) out.set((g[i] as { id: string }).id, fresh[i] as string);
  }
  return out;
}

/** Repair invalid or duplicate z-order keys in a freshly validated page. */
function repairIndices(shapes: Record<ShapeId, Shape>, repairs: string[]): void {
  const list = Object.values(shapes).map((s) => ({ id: s.id as string, parent: s.parent as string | null, index: s.index }));
  const fixes = assignOrder(list, false);
  if (fixes.size === 0) return;
  for (const [id, index] of fixes) (shapes[id] as Shape).index = index;
  repairs.push(`re-numbered the stacking order of ${fixes.size} shapes (invalid or duplicate order keys)`);
}

/** A parent cycle would hang any ancestor walk; re-root the shapes involved. */
function breakParentCycles(shapes: Record<ShapeId, Shape>, repairs: string[]): void {
  for (const start of Object.values(shapes)) {
    const seen = new Set<ShapeId>([start.id]);
    let cur = start.parent;
    while (cur !== null) {
      if (seen.has(cur)) {
        repairs.push(`broke a parent cycle at "${start.id}"`);
        start.parent = null;
        break;
      }
      seen.add(cur);
      cur = shapes[cur]?.parent ?? null;
    }
  }
}

function repairAssets(v: unknown): Doc['assets'] {
  if (!Array.isArray(v)) return [];
  return v
    .filter(isObj)
    .filter((a) => typeof a.id === 'string' && typeof a.ext === 'string')
    .map((a) => ({
      id: a.id as string,
      ext: a.ext as string,
      w: num(a.w, 0),
      h: num(a.h, 0),
      bytes: num(a.bytes, 0),
    }));
}

/**
 * Parse board JSON into a Doc, migrating and repairing as needed.
 * Throws FormatError only when the file is not recoverable at all.
 */
export function parseBoard(text: string): ParseReport {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new FormatError(`not valid JSON: ${(err as Error).message}`);
  }
  if (!isObj(raw)) throw new FormatError('top level is not an object');

  const fromVersion = num(raw.version, 1);
  if (fromVersion > CURRENT_VERSION) {
    throw new FormatError(
      `board was written by a newer version of Slate (file v${fromVersion}, this build reads v${CURRENT_VERSION})`
    );
  }

  const repairs: string[] = [];
  const migrated = migrate(raw, fromVersion, repairs);

  const pagesRaw = Array.isArray(migrated.pages) ? migrated.pages : [];
  const pages = pagesRaw.map((p, i) => repairPage(p, i, repairs));
  if (pages.length === 0) {
    repairs.push('board had no pages; created an empty one');
    pages.push(repairPage({}, 0, repairs));
  }

  const now = Date.now();
  const doc: Doc = {
    version: CURRENT_VERSION,
    id: str(migrated.id, createBoardId()) as BoardId,
    title: str(migrated.title, 'Untitled'),
    pages,
    assets: repairAssets(migrated.assets),
    createdAt: num(migrated.createdAt, now),
    modifiedAt: num(migrated.modifiedAt, now),
  };

  return { doc, fromVersion, repairs };
}

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

type RawDoc = Record<string, unknown>;

/**
 * One entry per version step. `from` is the version the input is at; the
 * function returns the document at `from + 1`.
 *
 * Add new steps to the END and bump DOC_VERSION in core/types.ts. Never edit
 * an existing step: somebody's board on disk depends on it behaving exactly as
 * it did when it was written.
 */
const MIGRATIONS: { from: number; apply: (doc: RawDoc, repairs: string[]) => RawDoc }[] = [
  {
    // v1 -> v2: z-order keys move from the old midpoint scheme (linear growth
    // when appending) to length-prefixed fractional indices. Every sibling
    // group is re-keyed preserving its exact order. Works on untrusted raw
    // JSON, so it only touches well-formed shape objects and returns copies.
    from: 1,
    apply: (doc) => {
      if (!Array.isArray(doc.pages)) return doc;
      const pages = doc.pages.map((page: unknown) => {
        if (!isObj(page) || !isObj(page.shapes)) return page;
        const raw = page.shapes;
        const entries: { id: string; parent: string | null; index: unknown }[] = [];
        for (const [key, v] of Object.entries(raw)) {
          if (!isObj(v)) continue;
          // A parent that is not on this page is re-rooted by repairPage, so
          // group such shapes with the root now and their keys stay unique.
          const p = typeof v.parent === 'string' && isObj(raw[v.parent]) ? v.parent : null;
          entries.push({ id: key, parent: p, index: v.index });
        }
        const fresh = assignOrder(entries, true);
        const shapes: Record<string, unknown> = {};
        for (const [key, v] of Object.entries(raw)) {
          const index = fresh.get(key);
          shapes[key] = index !== undefined && isObj(v) ? { ...v, index } : v;
        }
        return { ...page, shapes };
      });
      return { ...doc, pages };
    },
  },
];

function migrate(raw: RawDoc, fromVersion: number, repairs: string[]): RawDoc {
  let doc = raw;
  let v = fromVersion;
  while (v < CURRENT_VERSION) {
    const step = MIGRATIONS.find((m) => m.from === v);
    if (!step) {
      // No path forward: take what we can rather than refusing to open it.
      repairs.push(`no migration from v${v}; opened as-is`);
      break;
    }
    doc = step.apply(doc, repairs);
    v += 1;
  }
  return doc;
}

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

/** Derive the index row for a board without keeping the whole Doc in memory. */
export function metaForDoc(doc: Doc, file: string, thumb: string | null = null) {
  return {
    id: doc.id,
    title: doc.title,
    file,
    createdAt: doc.createdAt,
    modifiedAt: doc.modifiedAt,
    tags: [] as string[],
    favourite: false,
    thumb,
  };
}

/**
 * Collect the asset refs a document actually uses.
 *
 * `doc.assets` is the record, but belt and braces: this scans the image shapes
 * too, so a board whose assets array was lost can still be repaired from the
 * shapes that reference them.
 */
export function assetIdsInUse(doc: Doc): Set<string> {
  const out = new Set<string>();
  for (const page of doc.pages) {
    for (const shape of Object.values(page.shapes)) {
      if (shape.type === 'image' && shape.asset) out.add(shape.asset);
    }
  }
  return out;
}

/** Indices for shapes that arrived without one, keeping a stable order. */
export function reindexShapes(shapes: Shape[]): void {
  let prev: string | null = null;
  for (const s of shapes) {
    if (!s.index) {
      s.index = indexBetween(prev, null);
    }
    prev = s.index;
  }
}
