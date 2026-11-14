/**
 * Uniform grid hash — viewport culling and hit-testing.
 *
 * STUB. Owned by the `geometry` agent. Signatures frozen.
 *
 * This is what turns "draw the visible shapes" and "what did I just click" from
 * O(n) into roughly O(visible). It is on the hot path for every frame and every
 * pointer move, so: no allocation in query(), reuse the caller's output array.
 *
 * Cell size is in world units and adapts: a board of tiny shapes and a board of
 * huge ones should not share one bucket size. Rebuild on a big zoom change is
 * cheaper than a badly-sized grid.
 */

import type { Rect, ShapeId } from '@/core/types';

export interface SpatialIndex {
  /** Insert or move a shape. Safe to call with an id already present. */
  set(id: ShapeId, bounds: Rect): void;
  remove(id: ShapeId): void;
  clear(): void;
  readonly size: number;

  /**
   * Ids whose bounds intersect `area`, appended to `out`.
   * Returns `out`. Callers reuse one array across frames — do not allocate.
   * May over-report (cell granularity); callers do the exact test.
   */
  query(area: Rect, out: ShapeId[]): ShapeId[];

  /** Ids whose bounds contain the point, appended to `out`. */
  queryPoint(x: number, y: number, out: ShapeId[]): ShapeId[];

  /** Suggested cell size for the current contents, for the rebuild heuristic. */
  suggestedCellSize(): number;
  /** Re-bucket everything at a new cell size. */
  rebuild(cellSize: number): void;
}

/**
 * A shape whose bounds would span more than this many cells along either axis
 * is treated as "huge": instead of flooding every cell it touches (which would
 * blow up memory and insert/remove cost for one giant frame shape), it goes in
 * a small overflow set that every query checks unconditionally. Over-reporting
 * a huge shape in an unrelated query is fine — callers always do the exact
 * test — and this keeps normal-sized shapes from paying for it.
 */
const MAX_SPAN_CELLS = 64;

interface Entry {
  bounds: Rect;
  /** Cell keys this entry is bucketed under, or empty when `huge` is true. */
  cellKeys: string[];
  huge: boolean;
  /** Last query generation that already emitted this id (de-dupe, no alloc). */
  seenAt: number;
}

function cellKey(ix: number, iy: number): string {
  return ix + ',' + iy;
}

function cellRange(r: Rect, cellSize: number): { x0: number; y0: number; x1: number; y1: number } {
  const x0 = Math.floor(r.x / cellSize);
  const y0 = Math.floor(r.y / cellSize);
  // A zero-width/height rect still occupies the one cell it sits in.
  const x1 = Math.floor((r.x + Math.max(r.w, 0)) / cellSize);
  const y1 = Math.floor((r.y + Math.max(r.h, 0)) / cellSize);
  return { x0, y0, x1, y1 };
}

class GridIndex implements SpatialIndex {
  private cellSize: number;
  private cells = new Map<string, Set<ShapeId>>();
  private entries = new Map<ShapeId, Entry>();
  private hugeIds = new Set<ShapeId>();
  private queryGeneration = 0;

  constructor(cellSize: number) {
    this.cellSize = cellSize > 0 ? cellSize : 512;
  }

  get size(): number {
    return this.entries.size;
  }

  private unbucket(id: ShapeId, entry: Entry): void {
    if (entry.huge) {
      this.hugeIds.delete(id);
      return;
    }
    for (const key of entry.cellKeys) {
      const bucket = this.cells.get(key);
      if (!bucket) continue;
      bucket.delete(id);
      if (bucket.size === 0) this.cells.delete(key);
    }
  }

  set(id: ShapeId, bounds: Rect): void {
    const existing = this.entries.get(id);
    if (existing) this.unbucket(id, existing);

    const { x0, y0, x1, y1 } = cellRange(bounds, this.cellSize);
    const spanX = x1 - x0 + 1;
    const spanY = y1 - y0 + 1;
    const huge = spanX > MAX_SPAN_CELLS || spanY > MAX_SPAN_CELLS || spanX * spanY > MAX_SPAN_CELLS * MAX_SPAN_CELLS;

    const entry: Entry = existing ?? { bounds, cellKeys: [], huge: false, seenAt: -1 };
    entry.bounds = bounds;
    entry.huge = huge;
    entry.cellKeys = [];

    if (huge) {
      this.hugeIds.add(id);
    } else {
      for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
          const key = cellKey(ix, iy);
          entry.cellKeys.push(key);
          let bucket = this.cells.get(key);
          if (!bucket) {
            bucket = new Set();
            this.cells.set(key, bucket);
          }
          bucket.add(id);
        }
      }
    }

    this.entries.set(id, entry);
  }

  remove(id: ShapeId): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.unbucket(id, entry);
    this.entries.delete(id);
  }

  clear(): void {
    this.cells.clear();
    this.entries.clear();
    this.hugeIds.clear();
  }

  query(area: Rect, out: ShapeId[]): ShapeId[] {
    const gen = ++this.queryGeneration;

    for (const id of this.hugeIds) {
      const entry = this.entries.get(id);
      if (entry && entry.seenAt !== gen) {
        entry.seenAt = gen;
        out.push(id);
      }
    }

    const { x0, y0, x1, y1 } = cellRange(area, this.cellSize);
    const spanX = x1 - x0 + 1;
    const spanY = y1 - y0 + 1;

    // Walking cells costs O(area-in-cells), which is fine for a normal
    // viewport and catastrophic on an infinite canvas: zoomed out to 1e-6 the
    // visible rect spans ~1e9 world units, i.e. ~3e6 cells per axis and ~9e12
    // iterations — enough to lock the main thread so hard the tab cannot
    // reload. Whenever sweeping the grid would cost more than simply testing
    // every entry, do the latter: cost becomes O(min(cells, entries)), and the
    // direct bounds test is strictly more precise than cell granularity, so
    // this can only reduce over-reporting, never cause an under-report.
    const cellSweepCost = spanX * spanY;
    if (!Number.isFinite(cellSweepCost) || cellSweepCost > this.entries.size) {
      for (const [id, entry] of this.entries) {
        if (entry.seenAt === gen) continue;
        const b = entry.bounds;
        if (
          b.x <= area.x + area.w &&
          b.x + b.w >= area.x &&
          b.y <= area.y + area.h &&
          b.y + b.h >= area.y
        ) {
          entry.seenAt = gen;
          out.push(id);
        }
      }
      return out;
    }

    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        const bucket = this.cells.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (const id of bucket) {
          const entry = this.entries.get(id);
          if (entry && entry.seenAt !== gen) {
            entry.seenAt = gen;
            out.push(id);
          }
        }
      }
    }
    return out;
  }

  queryPoint(x: number, y: number, out: ShapeId[]): ShapeId[] {
    return this.query({ x, y, w: 0, h: 0 }, out);
  }

  suggestedCellSize(): number {
    if (this.entries.size === 0) return this.cellSize;
    const sizes: number[] = [];
    for (const entry of this.entries.values()) {
      sizes.push(Math.max(entry.bounds.w, entry.bounds.h));
    }
    sizes.sort((a, b) => a - b);
    const mid = Math.floor(sizes.length / 2);
    const median =
      sizes.length % 2 === 0 ? ((sizes[mid - 1] as number) + (sizes[mid] as number)) / 2 : (sizes[mid] as number);
    const suggested = median * 2;
    // Clamp to sensible bounds: a degenerate (zero-size) or absurdly huge
    // median shouldn't produce a useless bucket size.
    return clampCellSize(suggested);
  }

  rebuild(cellSize: number): void {
    const next = cellSize > 0 ? cellSize : this.cellSize;
    const all = Array.from(this.entries.entries()).map(([id, entry]) => [id, entry.bounds] as const);
    this.cellSize = next;
    this.cells.clear();
    this.entries.clear();
    this.hugeIds.clear();
    for (const [id, bounds] of all) this.set(id, bounds);
  }
}

function clampCellSize(size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 64;
  return Math.min(Math.max(size, 8), 1e6);
}

export function createSpatialIndex(cellSize = 512): SpatialIndex {
  return new GridIndex(cellSize);
}
