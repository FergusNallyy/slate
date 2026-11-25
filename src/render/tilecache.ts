/**
 * Tile cache — the static layer's pixel store.
 *
 * Panning or zooming a 20,000-shape board must cost a handful of blits, not a
 * redraw of every visible shape. The static layer is therefore carved into
 * fixed 512x512 DEVICE-px tiles, each rasterised once into an offscreen
 * surface and blitted afterwards.
 *
 * KEYING
 * ------
 *   (tileX, tileY, zoomBucket) + a document epoch.
 *
 * The epoch (docVersion) is not stored per tile, because a per-tile version in
 * the key would throw the whole cache away on every edit. Instead the cache is
 * told WHAT changed (applyTransaction / invalidate(area)) and drops only the
 * overlapping tiles. As a safety net, drawStatic() is handed the live
 * store.version: if it differs from the version the cache last heard about
 * through applyTransaction, an edit slipped past unreported, so EVERYTHING is
 * dropped. Unwired = slow, never stale.
 *
 * ZOOM BUCKETS
 * ------------
 *   bucket    = round(2 * log2(scale))        (half-powers of two)
 *   tileScale = 2^(bucket / 2)
 *
 * `scale` is device px per world unit (ViewState.scale, dpr included). Within a
 * bucket the true scale is within 2^(+-1/4) (0.84x..1.19x) of tileScale, so a
 * tile is blitted at most ~19% magnified or ~16% minified. Whole powers of two
 * would halve the number of redraws on zoom but allow a 41% magnification,
 * which visibly blurs; quarter-powers sharpen further but make a continuous
 * zoom miss twice as often. Half-powers are the compromise. At bucket-even
 * scales (1, 2, 0.5, ...) the blit is 1:1 and pixel-exact.
 *
 * A tile covers tileWorld = 512 / tileScale world units. Tile coordinates are
 * integers = floor(world / tileWorld); they stay exact to 2^53, i.e. at 1e9
 * world units even at scale 1e7.
 *
 * PRECISION
 * ---------
 * A tile is rendered with a ViewState whose origin is the tile's own world
 * corner (tx * tileWorld, float64) and whose scale is tileScale. Everything the
 * renderer reduces against `view.originX` is therefore reduced against the tile
 * corner in float64 first, exactly as the PRECISION CONTRACT in
 * backends/types.ts demands, so a tile at world x = 1e9 is exact.
 *
 * Blit destinations are camera-reduced in float64 too, then snapped to whole
 * device px using the SAME formula for a tile's right edge and its neighbour's
 * left edge, so adjacent tiles never leave a seam.
 *
 * BUDGET AND FALLBACK
 * -------------------
 * At most `tileBudget` tiles (default 2) are rasterised per frame, and none
 * after `msBudget` ms have been spent. A visible tile that is not ready is
 * drawn DIRECTLY that frame: its shapes, in z-order, clipped to the tile's
 * device rect. Clipping per tile region (rather than drawing the shape whole)
 * keeps z-order correct against neighbouring tiles that were blitted. Nothing
 * is ever blank. drawStatic() returns the number of tiles still pending; the
 * caller must schedule another frame while it is > 0.
 *
 * Leftover budget prefetches a ring of tiles around the viewport so a pan
 * mostly lands on tiles that already exist.
 *
 * MEMORY
 * ------
 * LRU over total cached pixels, default 128,000,000 px (488 tiles; RGBA8 =
 * ~488 MB worst case, usually far less since empty tiles hold no bitmap).
 * Tiles touched this frame are never evicted, so the cap can be exceeded by
 * one frame's working set. Evicted bitmaps are close()d. A separate maxTiles
 * cap bounds the bookkeeping of empty tiles on an endless pan.
 *
 * CORRECTNESS NOTES
 * -----------------
 * - spatial.query() over-reports (cell granularity + overflow set of huge
 *   shapes returned by EVERY query). Every candidate gets an exact
 *   rotated-bounds test against the tile rect before it is drawn.
 * - An invalidated tile is DELETED, not marked: a stale bitmap can never be
 *   blitted.
 * - Shapes bleed past their bounds (stroke caps, shadows), so both the
 *   candidate test and invalidation inflate by `bleedPx` device px plus
 *   `bleedWorld` world units.
 */

import type { Patch, Rect, Shape, ShapeId, Transaction, ViewState } from '@/core/types';
import type { Painter, RendererBackend } from '@/render/backends/types';
import type { SpatialIndex } from '@/core/spatial';

export const TILE_SIZE = 512;

/** Default cap on cached pixels (see MEMORY above). */
export const DEFAULT_MAX_PIXELS = 128_000_000;

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Quantise a device scale to a half-power-of-two bucket index. */
export function zoomBucket(scale: number): number {
  if (!(scale > 0) || !Number.isFinite(scale)) return 0;
  return Math.round(2 * Math.log2(scale));
}

/** The scale tiles of `bucket` are rasterised at. */
export function bucketScale(bucket: number): number {
  return Math.pow(2, bucket / 2);
}

/** World-space edge length of one tile in `bucket`. */
export function tileWorldSize(bucket: number, tileSize: number = TILE_SIZE): number {
  return tileSize / bucketScale(bucket);
}

/** Tile coordinate containing world coordinate `w`. */
export function tileIndexOf(w: number, tileWorld: number): number {
  return Math.floor(w / tileWorld);
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The slice of RendererBackend the cache needs; injectable for tests. */
export type TileSurface = Pick<RendererBackend, 'createOffscreen' | 'blit'>;

export interface TileCacheOpts {
  surface: TileSurface;
  /** The live spatial index (store.index). */
  index: Pick<SpatialIndex, 'query'>;
  getShape: (id: ShapeId) => Shape | undefined;
  /** Current page in ascending z-order (store.ordered). Called once per doc version. */
  ordered: () => readonly Shape[];
  /**
   * Optional z-rank source. When given, the cache neither calls `ordered` nor
   * builds its own rank map (the renderer already owns one; building it twice
   * per edit costs two 20k-entry maps). Must be fresh for the doc version
   * passed to drawStatic.
   */
  rankOf?: (id: ShapeId) => number;
  /**
   * Called after the last shape of a tile has been drawn through `drawShape`,
   * while the target painter still has the tile's clip / surface. Lets the
   * renderer flush batched proxy rects before the pass ends.
   */
  endBatch?: (p: Painter) => void;
  /**
   * Proxy drawing: when a visible tile is missing, tiles of neighbouring zoom
   * buckets are blitted (scaled) in its place before falling back to direct
   * drawing. Default true.
   */
  standIn?: boolean;
  /**
   * Draw one shape through `p` using `view` (a tile view, or the real view for
   * fallback). Must be the renderer's own drawShape so tile pixels match.
   */
  drawShape: (p: Painter, shape: Shape, view: ViewState, now: number) => void;
  /** Shapes drawn elsewhere (active layer / ghosted). Changing the answer requires invalidate(). */
  skip?: (shape: Shape) => boolean;
  /** Real bounds of a shape (util bounds). Default: rotated x/y/w/h box. */
  boundsOf?: (shape: Shape) => Rect;
  /** Monotonic ms clock; default performance.now / Date.now. */
  now?: () => number;
  tileSize?: number;
  tileBudget?: number;
  msBudget?: number;
  maxPixels?: number;
  maxTiles?: number;
  prefetchRing?: number;
  bleedPx?: number;
  bleedWorld?: number;
}

export interface TileCacheTunables {
  /** Max tiles rasterised per frame. */
  tileBudget: number;
  /** No further tile is started once this many ms have elapsed in a frame (>=1 tile always allowed). */
  msBudget: number;
  maxPixels: number;
  maxTiles: number;
  /** Ring width (tiles) prefetched around the viewport with spare budget; 0 disables. */
  prefetchRing: number;
  bleedPx: number;
  bleedWorld: number;
}

export interface TileCacheStats {
  // This frame
  /** Tiles blitted from cache (non-empty). */
  blitted: number;
  /** Tiles rasterised this frame (visible + prefetch). */
  rendered: number;
  /** Visible tiles drawn directly because not ready. */
  fallback: number;
  /** Visible tiles covered by scaled tiles of a neighbouring zoom bucket. */
  standIn: number;
  /** Visible tiles that were ready and known to be empty. */
  empty: number;
  /** Tiles still wanted but not ready; caller must schedule another frame if > 0. */
  pending: number;
  frameHitRate: number;
  // Cache
  tiles: number;
  pixels: number;
  evicted: number;
  // Cumulative over visible tiles: found ready at the start of the frame.
  lookups: number;
  hits: number;
  hitRate: number;
}

export interface TileCache {
  readonly tunables: TileCacheTunables;
  readonly stats: TileCacheStats;
  /**
   * Paint the shapes of the static layer into `p` (the begin('static') painter,
   * after the background). Returns false if tiling is unavailable (no offscreen
   * support or an absurd viewport): the caller must then draw directly itself.
   */
  drawStatic(p: Painter, view: ViewState, docVersion: number, pageId: string, now: number): boolean;
  /** Drop tiles overlapping `area` (world coords). */
  invalidate(area: Rect): void;
  invalidateAll(): void;
  /** Feed every committed transaction (store.subscribe). `version` is store.version after it. */
  applyTransaction(tx: Transaction, version: number): void;
  resetStats(): void;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

interface Tile {
  tx: number;
  ty: number;
  bucket: number;
  /** null = rendered, contained nothing: blits nothing and costs no pixels. */
  bitmap: ImageBitmap | null;
  pixels: number;
  lastFrame: number;
  prev: Tile | null;
  next: Tile | null;
}

/** Hard limit on viewport tiles; beyond it (absurd dpr/size) tiling is declined. */
const MAX_VISIBLE_TILES = 1024;

function defaultNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function createTileCache(opts: TileCacheOpts): TileCache {
  const { surface, index, getShape, ordered, drawShape } = opts;
  const externalRank = opts.rankOf;
  const endBatch = opts.endBatch;
  const useStandIn = opts.standIn ?? true;
  const skip = opts.skip;
  const customBounds = opts.boundsOf;
  const clock = opts.now ?? defaultNow;
  const TS = opts.tileSize ?? TILE_SIZE;

  const tunables: TileCacheTunables = {
    tileBudget: opts.tileBudget ?? 2,
    msBudget: opts.msBudget ?? 8,
    maxPixels: opts.maxPixels ?? DEFAULT_MAX_PIXELS,
    maxTiles: opts.maxTiles ?? 4096,
    prefetchRing: opts.prefetchRing ?? 1,
    bleedPx: opts.bleedPx ?? 16,
    bleedWorld: opts.bleedWorld ?? 8,
  };

  const stats: TileCacheStats = {
    blitted: 0,
    rendered: 0,
    fallback: 0,
    standIn: 0,
    empty: 0,
    pending: 0,
    frameHitRate: 1,
    tiles: 0,
    pixels: 0,
    evicted: 0,
    lookups: 0,
    hits: 0,
    hitRate: 1,
  };

  // bucket -> tx -> ty -> Tile. Nested numeric maps: lookups allocate nothing.
  const buckets = new Map<number, Map<number, Map<number, Tile>>>();
  // LRU list: head side = least recently used.
  const head: Tile = { tx: 0, ty: 0, bucket: 0, bitmap: null, pixels: 0, lastFrame: 0, prev: null, next: null };
  const tail: Tile = { tx: 0, ty: 0, bucket: 0, bitmap: null, pixels: 0, lastFrame: 0, prev: null, next: null };
  head.next = tail;
  tail.prev = head;

  let tileCount = 0;
  let pixelCount = 0;
  let frame = 0;
  let supported = true;

  // Sync state (see KEYING).
  let syncedVersion = -1;
  let syncedPage: string | null = null;
  let syncedDpr = -1;

  // z-order rank, rebuilt lazily per doc version.
  const rank = new Map<ShapeId, number>();
  let rankVersion = -2;
  let rankPage: string | null = null;

  // Reused scratch.
  const qBuf: ShapeId[] = [];
  const cand: Shape[] = [];
  const qArea: Rect = { x: 0, y: 0, w: 0, h: 0 };
  const bScratch: Rect = { x: 0, y: 0, w: 0, h: 0 };
  const dst: Rect = { x: 0, y: 0, w: 0, h: 0 };
  const missX: number[] = [];
  const missY: number[] = [];
  const tileView: ViewState = {
    originX: 0,
    originY: 0,
    scale: 1,
    vw: TS,
    vh: TS,
    dw: TS,
    dh: TS,
    dpr: 1,
    visible: { x: 0, y: 0, w: 0, h: 0 },
  };

  const rankOf = externalRank ?? ((id: ShapeId): number => rank.get(id) ?? 0x7fffffff);
  // Keyed numeric sort scratch: key = rank * 2^20 + candidate slot. A native
  // Float64Array sort beats a comparator doing two Map lookups per compare.
  const SLOT_BITS = 1048576;
  let keyBuf = new Float64Array(256);
  const sorted: Shape[] = [];

  // -- tile map ------------------------------------------------------------

  function getTile(bucket: number, tx: number, ty: number): Tile | undefined {
    return buckets.get(bucket)?.get(tx)?.get(ty);
  }

  function putTile(t: Tile): void {
    let bm = buckets.get(t.bucket);
    if (!bm) buckets.set(t.bucket, (bm = new Map()));
    let col = bm.get(t.tx);
    if (!col) bm.set(t.tx, (col = new Map()));
    col.set(t.ty, t);
    // append at MRU end
    const last = tail.prev as Tile;
    t.prev = last;
    t.next = tail;
    last.next = t;
    tail.prev = t;
    tileCount++;
    pixelCount += t.pixels;
    stats.tiles = tileCount;
    stats.pixels = pixelCount;
  }

  function removeTile(t: Tile): void {
    const bm = buckets.get(t.bucket);
    const col = bm?.get(t.tx);
    if (bm && col) {
      col.delete(t.ty);
      if (col.size === 0) {
        bm.delete(t.tx);
        if (bm.size === 0) buckets.delete(t.bucket);
      }
    }
    (t.prev as Tile).next = t.next;
    (t.next as Tile).prev = t.prev;
    t.prev = t.next = null;
    tileCount--;
    pixelCount -= t.pixels;
    stats.tiles = tileCount;
    stats.pixels = pixelCount;
    if (t.bitmap) {
      t.bitmap.close();
      t.bitmap = null;
    }
  }

  function touch(t: Tile): void {
    t.lastFrame = frame;
    if (tail.prev === t) return;
    (t.prev as Tile).next = t.next;
    (t.next as Tile).prev = t.prev;
    const last = tail.prev as Tile;
    t.prev = last;
    t.next = tail;
    last.next = t;
    tail.prev = t;
  }

  function evict(): void {
    let t = head.next as Tile;
    while (t !== tail && (pixelCount > tunables.maxPixels || tileCount > tunables.maxTiles)) {
      // List is in recency order, so once we reach a tile used this frame
      // everything after it is too: the working set is protected.
      if (t.lastFrame === frame) break;
      const next = t.next as Tile;
      removeTile(t);
      stats.evicted++;
      t = next;
    }
  }

  // -- geometry ------------------------------------------------------------

  /** Exact world bounds of `s`, written to `out`. Rotation-aware. */
  function boundsInto(s: Shape, out: Rect): Rect {
    if (customBounds) {
      const b = customBounds(s);
      out.x = b.x;
      out.y = b.y;
      out.w = b.w;
      out.h = b.h;
      return out;
    }
    if (s.rotation === 0) {
      out.x = s.x;
      out.y = s.y;
      out.w = s.w;
      out.h = s.h;
      return out;
    }
    const hw = s.w / 2;
    const hh = s.h / 2;
    const c = Math.abs(Math.cos(s.rotation));
    const sn = Math.abs(Math.sin(s.rotation));
    const ex = c * hw + sn * hh;
    const ey = sn * hw + c * hh;
    out.x = s.x + hw - ex;
    out.y = s.y + hh - ey;
    out.w = ex * 2;
    out.h = ey * 2;
    return out;
  }

  function marginFor(tileScale: number): number {
    return tunables.bleedPx / tileScale + tunables.bleedWorld;
  }

  function ensureRank(): void {
    if (externalRank) return;
    if (rankVersion === syncedVersion && rankPage === syncedPage) return;
    rank.clear();
    const list = ordered();
    for (let i = 0; i < list.length; i++) rank.set((list[i] as Shape).id, i);
    rankVersion = syncedVersion;
    rankPage = syncedPage;
  }

  /**
   * Fill `cand` with the shapes that truly intersect world rect (x,y,w,h),
   * in z-order. The index over-reports, so the exact test happens here.
   */
  function gather(x: number, y: number, w: number, h: number): void {
    ensureRank();
    qArea.x = x;
    qArea.y = y;
    qArea.w = w;
    qArea.h = h;
    qBuf.length = 0;
    index.query(qArea, qBuf);
    cand.length = 0;
    const x1 = x + w;
    const y1 = y + h;
    for (let i = 0; i < qBuf.length; i++) {
      const s = getShape(qBuf[i] as ShapeId);
      if (!s || s.hidden) continue;
      if (skip && skip(s)) continue;
      const b = boundsInto(s, bScratch);
      if (b.x > x1 || b.x + b.w < x || b.y > y1 || b.y + b.h < y) continue;
      cand.push(s);
    }
    const n = cand.length;
    if (n > 1 && n < SLOT_BITS) {
      if (keyBuf.length < n) keyBuf = new Float64Array(Math.max(n, keyBuf.length * 2));
      for (let i = 0; i < n; i++) keyBuf[i] = rankOf((cand[i] as Shape).id) * SLOT_BITS + i;
      const view = keyBuf.subarray(0, n);
      view.sort();
      sorted.length = 0;
      for (let i = 0; i < n; i++) {
        const k = view[i] as number;
        sorted.push(cand[k - Math.floor(k / SLOT_BITS) * SLOT_BITS] as Shape);
      }
      for (let i = 0; i < n; i++) cand[i] = sorted[i] as Shape;
    }
  }

  // -- rendering -----------------------------------------------------------

  /** Rasterise one tile into the cache. Returns false if offscreen is unavailable. */
  function renderTile(bucket: number, tx: number, ty: number, dpr: number, now: number): boolean {
    const ts = bucketScale(bucket);
    const tw = TS / ts;
    const ox = tx * tw;
    const oy = ty * tw;
    const m = marginFor(ts);
    gather(ox - m, oy - m, tw + 2 * m, tw + 2 * m);

    const t: Tile = { tx, ty, bucket, bitmap: null, pixels: 0, lastFrame: frame, prev: null, next: null };
    if (cand.length > 0) {
      const off = surface.createOffscreen(TS, TS);
      if (!off) {
        supported = false;
        return false;
      }
      tileView.originX = ox;
      tileView.originY = oy;
      tileView.scale = ts;
      tileView.dpr = dpr;
      tileView.vw = TS / dpr;
      tileView.vh = TS / dpr;
      const vis = tileView.visible;
      vis.x = ox - m;
      vis.y = oy - m;
      vis.w = tw + 2 * m;
      vis.h = tw + 2 * m;
      for (let i = 0; i < cand.length; i++) drawShape(off.painter, cand[i] as Shape, tileView, now);
      if (endBatch) endBatch(off.painter);
      t.bitmap = off.commit();
      t.pixels = TS * TS;
    }
    putTile(t);
    stats.rendered++;
    return true;
  }

  /** Draw the shapes of one tile region directly, clipped to `dst`. */
  function drawFallback(
    p: Painter,
    view: ViewState,
    wx: number,
    wy: number,
    ww: number,
    now: number
  ): void {
    const m = marginFor(view.scale);
    gather(wx - m, wy - m, ww + 2 * m, ww + 2 * m);
    if (cand.length === 0) return;
    p.save();
    p.setTransform(0, 0, 0, 1);
    p.beginPath();
    p.rect(dst.x, dst.y, dst.w, dst.h);
    p.clip();
    for (let i = 0; i < cand.length; i++) drawShape(p, cand[i] as Shape, view, now);
    if (endBatch) endBatch(p);
    p.restore();
  }

  /**
   * Cover the missing tile (tx,ty,bucket) with scaled tiles of a neighbouring
   * bucket, clipped to `dst`. Needs every overlapping tile of ONE neighbour
   * bucket to exist (empty tiles count), else returns false and nothing is
   * drawn. Blurry for a few frames beats a direct redraw of the whole tile.
   */
  const NEIGHBOURS = [1, -1, 2, -2];
  function drawStandIn(p: Painter, view: ViewState, bucket: number, tx: number, ty: number, tw: number): boolean {
    const wx0 = tx * tw;
    const wy0 = ty * tw;
    for (let k = 0; k < NEIGHBOURS.length; k++) {
      const nb = bucket + (NEIGHBOURS[k] as number);
      if (!buckets.has(nb)) continue;
      const nts = bucketScale(nb);
      const ntw = TS / nts;
      const ix0 = tileIndexOf(wx0, ntw);
      const iy0 = tileIndexOf(wy0, ntw);
      const ix1 = tileIndexOf(wx0 + tw, ntw);
      const iy1 = tileIndexOf(wy0 + tw, ntw);
      if ((ix1 - ix0 + 1) * (iy1 - iy0 + 1) > 16) continue;
      let ok = true;
      let any = false;
      for (let iy = iy0; iy <= iy1 && ok; iy++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const t = getTile(nb, ix, iy);
          if (!t) {
            ok = false;
            break;
          }
          if (t.bitmap) any = true;
        }
      }
      if (!ok) continue;
      if (any) {
        p.save();
        p.setTransform(0, 0, 0, 1);
        p.beginPath();
        p.rect(dst.x, dst.y, dst.w, dst.h);
        p.clip();
        const sd: Rect = { x: 0, y: 0, w: 0, h: 0 };
        for (let iy = iy0; iy <= iy1; iy++) {
          for (let ix = ix0; ix <= ix1; ix++) {
            const t = getTile(nb, ix, iy) as Tile;
            if (!t.bitmap) continue;
            touch(t);
            const x0 = Math.round((ix * ntw - view.originX) * view.scale);
            const y0 = Math.round((iy * ntw - view.originY) * view.scale);
            sd.x = x0;
            sd.y = y0;
            sd.w = Math.round(((ix + 1) * ntw - view.originX) * view.scale) - x0;
            sd.h = Math.round(((iy + 1) * ntw - view.originY) * view.scale) - y0;
            surface.blit('static', t.bitmap, sd);
          }
        }
        p.restore();
      }
      return true;
    }
    return false;
  }

  function sync(docVersion: number, pageId: string, dpr: number): void {
    if (docVersion !== syncedVersion || pageId !== syncedPage || dpr !== syncedDpr) {
      invalidateAll();
      syncedVersion = docVersion;
      syncedPage = pageId;
      syncedDpr = dpr;
    }
  }

  function drawStatic(p: Painter, view: ViewState, docVersion: number, pageId: string, now: number): boolean {
    frame++;
    stats.blitted = stats.rendered = stats.fallback = stats.standIn = stats.empty = stats.pending = 0;
    stats.frameHitRate = 1;
    if (!supported) return false;

    const scale = view.scale;
    if (!(scale > 0) || !Number.isFinite(scale) || !(view.dw > 0) || !(view.dh > 0)) return false;
    if (!Number.isFinite(view.originX) || !Number.isFinite(view.originY)) return false;

    const bucket = zoomBucket(scale);
    const ts = bucketScale(bucket);
    const tw = TS / ts;
    const tx0 = tileIndexOf(view.originX, tw);
    const ty0 = tileIndexOf(view.originY, tw);
    const tx1 = tileIndexOf(view.originX + view.dw / scale, tw);
    const ty1 = tileIndexOf(view.originY + view.dh / scale, tw);
    const nx = tx1 - tx0 + 1;
    const ny = ty1 - ty0 + 1;
    if (!(nx * ny <= MAX_VISIBLE_TILES)) return false;

    sync(docVersion, pageId, view.dpr);

    // 1. Which visible tiles are not ready? (This is the hit-rate measurement.)
    missX.length = 0;
    missY.length = 0;
    let hits = 0;
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        if (getTile(bucket, tx, ty)) hits++;
        else {
          missX.push(tx);
          missY.push(ty);
        }
      }
    }
    const total = nx * ny;
    stats.lookups += total;
    stats.hits += hits;
    stats.frameHitRate = hits / total;
    stats.hitRate = stats.lookups > 0 ? stats.hits / stats.lookups : 1;

    // 2. Nearest-to-centre first (insertion sort on the parallel arrays).
    const cx = (tx0 + tx1) / 2;
    const cy = (ty0 + ty1) / 2;
    for (let i = 1; i < missX.length; i++) {
      const x = missX[i] as number;
      const y = missY[i] as number;
      const d = (x - cx) * (x - cx) + (y - cy) * (y - cy);
      let j = i - 1;
      while (j >= 0) {
        const dx = (missX[j] as number) - cx;
        const dy = (missY[j] as number) - cy;
        if (dx * dx + dy * dy <= d) break;
        missX[j + 1] = missX[j] as number;
        missY[j + 1] = missY[j] as number;
        j--;
      }
      missX[j + 1] = x;
      missY[j + 1] = y;
    }

    // 3. Rasterise within budget: visible first, then the prefetch ring.
    const t0 = clock();
    const budget = tunables.tileBudget;
    const dpr = view.dpr;
    const canRender = (): boolean =>
      stats.rendered < budget && (stats.rendered === 0 || clock() - t0 < tunables.msBudget);
    let visibleLeft = missX.length;
    for (let i = 0; i < missX.length && supported && canRender(); i++) {
      if (renderTile(bucket, missX[i] as number, missY[i] as number, dpr, now)) visibleLeft--;
    }
    if (supported && tunables.prefetchRing > 0) {
      const r = tunables.prefetchRing;
      for (let ty = ty0 - r; ty <= ty1 + r; ty++) {
        const interiorRow = ty >= ty0 && ty <= ty1;
        for (let tx = tx0 - r; tx <= tx1 + r; tx++) {
          if (interiorRow && tx >= tx0 && tx <= tx1) continue;
          if (getTile(bucket, tx, ty)) continue;
          if (supported && visibleLeft === 0 && canRender()) {
            renderTile(bucket, tx, ty, dpr, now);
          } else {
            stats.pending++;
          }
        }
      }
    }

    // 4. Compose the frame: blit ready tiles, fall back to direct drawing.
    for (let ty = ty0; ty <= ty1; ty++) {
      const wy0 = ty * tw;
      const dy0 = Math.round((wy0 - view.originY) * scale);
      const dy1 = Math.round(((ty + 1) * tw - view.originY) * scale);
      for (let tx = tx0; tx <= tx1; tx++) {
        const wx0 = tx * tw;
        dst.x = Math.round((wx0 - view.originX) * scale);
        dst.y = dy0;
        dst.w = Math.round(((tx + 1) * tw - view.originX) * scale) - dst.x;
        dst.h = dy1 - dy0;
        const t = supported ? getTile(bucket, tx, ty) : undefined;
        if (t) {
          touch(t);
          if (t.bitmap) {
            surface.blit('static', t.bitmap, dst);
            stats.blitted++;
          } else {
            stats.empty++;
          }
        } else if (supported && useStandIn && drawStandIn(p, view, bucket, tx, ty, tw)) {
          stats.standIn++;
          stats.pending++;
        } else {
          drawFallback(p, view, wx0, wy0, tw, now);
          stats.fallback++;
          stats.pending++;
        }
      }
    }

    evict();
    stats.tiles = tileCount;
    stats.pixels = pixelCount;
    return true;
  }

  // -- invalidation --------------------------------------------------------

  function invalidate(area: Rect): void {
    const ax = area.x;
    const ay = area.y;
    const aw = area.w;
    const ah = area.h;
    if (!Number.isFinite(ax + ay + aw + ah)) {
      invalidateAll();
      return;
    }
    // Walk the (bounded) cache, not the tile range: an area spanning
    // millions of tiles costs O(cache size), not O(area).
    let t = head.next as Tile;
    while (t !== tail) {
      const next = t.next as Tile;
      const ts = bucketScale(t.bucket);
      const tw = TS / ts;
      const m = marginFor(ts);
      const x0 = t.tx * tw - m;
      const y0 = t.ty * tw - m;
      const x1 = (t.tx + 1) * tw + m;
      const y1 = (t.ty + 1) * tw + m;
      if (!(ax > x1 || ax + aw < x0 || ay > y1 || ay + ah < y0)) removeTile(t);
      t = next;
    }
  }

  function invalidateAll(): void {
    let t = head.next as Tile;
    while (t !== tail) {
      const next = t.next as Tile;
      removeTile(t);
      t = next;
    }
  }

  const sa: Rect = { x: 0, y: 0, w: 0, h: 0 };
  function invalidateShapeBounds(s: Shape): void {
    const b = boundsInto(s, sa);
    invalidate(b);
  }

  function applyTransaction(tx: Transaction, version: number): void {
    syncedVersion = version;
    const patches: readonly Patch[] = tx.patches;
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i] as Patch;
      switch (p.op) {
        case 'add':
        case 'remove':
          invalidateShapeBounds(p.shape);
          break;
        case 'update': {
          const cur = getShape(p.id);
          if (!cur) {
            // Updated then removed within one transaction: the pre-update
            // bounds are unrecoverable, so be safe.
            invalidateAll();
            break;
          }
          invalidateShapeBounds(cur);
          invalidateShapeBounds({ ...cur, ...p.before } as Shape);
          invalidateShapeBounds({ ...cur, ...p.after } as Shape);
          break;
        }
        case 'camera':
          break; // panning never invalidates
        default:
          invalidateAll(); // page / doc
      }
    }
  }

  return {
    tunables,
    stats,
    drawStatic,
    invalidate,
    invalidateAll,
    applyTransaction,
    resetStats(): void {
      stats.lookups = 0;
      stats.hits = 0;
      stats.hitRate = 1;
      stats.evicted = 0;
    },
    dispose(): void {
      invalidateAll();
      rank.clear();
    },
  };
}
