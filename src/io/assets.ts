/**
 * Asset store — content-addressed image bytes, decoded bitmaps and mip levels.
 *
 * Owned by the `images` agent (Wave 2).
 *
 * Storage design
 * --------------
 * Images are never base64-inlined into a board. Each image is written once as a
 * sidecar file `assets/<sha1>.<ext>` and a shape refers to it by that hash. The
 * same screenshot pasted into ten boards costs one file. This module is the
 * in-memory half plus hashing; the bytes go through an injectable `AssetSink`:
 *   - `createMemoryAssetSink()`      a Map, for tests and as a fallback
 *   - `createIndexedDbAssetSink()`   browser dev, so pastes survive a reload
 *   - Wave 4 supplies a Tauri filesystem sink and calls `setAssetStore`.
 *
 * SHA-1 here is a CONTENT ADDRESS, not a security measure. It only has to make
 * identical bytes map to identical names. Do not "upgrade" it to a stronger
 * hash on the grounds that it is a security primitive; it is not used as one,
 * and changing the hash would orphan every existing sidecar file.
 *
 * Renderer contract (the shapes agent's image util depends on this)
 * -----------------------------------------------------------------
 *  - `getBitmap(id, targetWidthPx?)` is SYNCHRONOUS and never blocks. It returns
 *    a cached ImageBitmap, or null if nothing is decoded yet. On a miss it kicks
 *    off the async decode (or mip generation) in the background and returns the
 *    nearest level that IS cached (so a drawing never flashes blank once any
 *    level exists), or null if none exists yet.
 *  - When a decode or mip lands, every `subscribe` listener is called with the
 *    asset id. The renderer should respond by invalidating the layer(s) that
 *    show that asset.
 *  - `targetWidthPx` is the on-screen width in DEVICE pixels (world width times
 *    camera scale times dpr). Omit it to get the full-resolution level.
 *  - Returned bitmaps are owned by the cache. Do not `close()` them. A bitmap
 *    may be evicted (and closed) by a later decode, so use it for the current
 *    draw only.
 *
 * Memory
 * ------
 * Decoded bitmaps and mip levels share one LRU keyed by "<asset>#<level>",
 * capped on total pixels (default 256 megapixels, roughly 1 GiB as RGBA8 — lower
 * it via `createAssetStore({ maxPixels })` on constrained machines). Drawing
 * touches an entry, so eviction order is least recently drawn.
 */

import type { AssetId, AssetRef } from '@/core/types';

// ---------------------------------------------------------------------------
// Errors and allowlist
// ---------------------------------------------------------------------------

export class AssetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssetError';
  }
}

/** MIME type -> file extension. This allowlist is the only accepted input set. */
const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

/** `accept` attribute value for file pickers. */
export const ACCEPTED_IMAGE_ACCEPT = Object.keys(MIME_TO_EXT).join(',');

/** Normalises "image/PNG; charset=x" -> "image/png". */
export function normaliseMime(mime: string): string {
  return mime.split(';')[0]!.trim().toLowerCase();
}

export function isSupportedMime(mime: string): boolean {
  return Object.prototype.hasOwnProperty.call(MIME_TO_EXT, normaliseMime(mime));
}

/** Extension for an allowed MIME type. Throws AssetError for anything else. */
export function extForMime(mime: string): string {
  const norm = normaliseMime(mime);
  const ext = Object.prototype.hasOwnProperty.call(MIME_TO_EXT, norm) ? MIME_TO_EXT[norm] : undefined;
  if (!ext) throw new AssetError(`Unsupported image type "${mime}". Use PNG, JPEG, GIF, WebP or SVG.`);
  return ext;
}

/** MIME type for a stored extension. Undefined for an unknown extension. */
export function mimeForExt(ext: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(EXT_TO_MIME, ext) ? EXT_TO_MIME[ext] : undefined;
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/** Lower-case hex of a byte buffer. */
export function toHex(bytes: Uint8Array | ArrayBuffer): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < u8.length; i++) out += u8[i]!.toString(16).padStart(2, '0');
  return out;
}

/** Content address of `bytes`: SHA-1 hex. See the module note on why SHA-1. */
export async function sha1Hex(bytes: Uint8Array, subtle: Pick<SubtleCrypto, 'digest'>): Promise<AssetId> {
  const digest = await subtle.digest('SHA-1', bytes as Uint8Array<ArrayBuffer>);
  return toHex(digest);
}

// ---------------------------------------------------------------------------
// Sinks (byte persistence)
// ---------------------------------------------------------------------------

/**
 * Persists asset bytes. Keyed by (id, ext); the same id always has the same
 * bytes, so writes are idempotent and may be repeated safely.
 */
export interface AssetSink {
  write(id: AssetId, ext: string, bytes: Uint8Array): Promise<void>;
  read(id: AssetId, ext: string): Promise<Uint8Array | null>;
}

export function createMemoryAssetSink(): AssetSink {
  const files = new Map<string, Uint8Array>();
  const key = (id: AssetId, ext: string) => `${id}.${ext}`;
  return {
    async write(id, ext, bytes) {
      // Copy: a view may sit on a larger buffer, and we must not alias the caller's.
      files.set(key(id, ext), bytes.slice());
    },
    async read(id, ext) {
      return files.get(key(id, ext)) ?? null;
    },
  };
}

/**
 * Browser-dev sink backed by IndexedDB. Opens lazily, so constructing it is
 * free and never throws; a missing IndexedDB surfaces on the first read/write.
 */
export function createIndexedDbAssetSink(dbName = 'slate-assets'): AssetSink {
  const STORE = 'assets';
  let dbPromise: Promise<IDBDatabase> | null = null;

  function open(): Promise<IDBDatabase> {
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
          reject(new AssetError('IndexedDB is not available in this environment'));
          return;
        }
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore(STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new AssetError('IndexedDB open failed'));
      });
      // Allow a retry on the next call if opening failed.
      dbPromise.catch(() => {
        dbPromise = null;
      });
    }
    return dbPromise;
  }

  async function run<T>(mode: IDBTransactionMode, body: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = body(tx.objectStore(STORE));
      let result: T | undefined;
      req.onsuccess = () => {
        result = req.result;
      };
      tx.oncomplete = () => resolve(result as T);
      tx.onerror = () => reject(tx.error ?? new AssetError('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new AssetError('IndexedDB transaction aborted'));
    });
  }

  const key = (id: AssetId, ext: string) => `${id}.${ext}`;

  return {
    async write(id, ext, bytes) {
      // Copy first: structured clone of a typed-array view clones its WHOLE
      // underlying buffer, which would silently store extra bytes.
      const copy = bytes.slice();
      await run('readwrite', (s) => s.put(copy, key(id, ext)));
    },
    async read(id, ext) {
      const v = await run<unknown>('readonly', (s) => s.get(key(id, ext)));
      return v instanceof Uint8Array ? v : null;
    },
  };
}

// ---------------------------------------------------------------------------
// Platform (the browser APIs, injectable for tests)
// ---------------------------------------------------------------------------

export interface AssetPlatform {
  subtle: Pick<SubtleCrypto, 'digest'>;
  /** Decode png/jpeg/gif/webp bytes at natural size. */
  decodeRaster(bytes: Uint8Array, mime: string): Promise<ImageBitmap>;
  /** Rasterise SVG markup at its intrinsic size. */
  rasteriseSvg(bytes: Uint8Array): Promise<ImageBitmap>;
  /** Produce a resampled copy of `src` at w x h. */
  resize(src: ImageBitmap, w: number, h: number): Promise<ImageBitmap>;
}

/** Used when an SVG declares no intrinsic size. */
const SVG_FALLBACK_PX = 512;

/** Browser implementation. Needs createImageBitmap, Blob, Image and a canvas. */
export function browserPlatform(): AssetPlatform {
  return {
    get subtle() {
      return globalThis.crypto.subtle;
    },
    decodeRaster(bytes, mime) {
      return createImageBitmap(new Blob([bytes as BlobPart], { type: mime }));
    },
    async rasteriseSvg(bytes) {
      // An SVG loaded through <img> runs in a sandbox: no scripts, no external loads.
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/svg+xml' }));
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        const w = img.naturalWidth || SVG_FALLBACK_PX;
        const h = img.naturalHeight || SVG_FALLBACK_PX;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new AssetError('2D canvas is not available');
        ctx.drawImage(img, 0, 0, w, h);
        return await createImageBitmap(canvas);
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    resize(src, w, h) {
      return createImageBitmap(src, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
    },
  };
}

// ---------------------------------------------------------------------------
// Mip maths (pure)
// ---------------------------------------------------------------------------

/** Deepest mip level generated: 1/256 of natural size. */
export const MAX_MIP_LEVEL = 8;

/** Width of mip level k (0 = full). Never below 1px. */
export function levelSize(natural: number, level: number): number {
  return Math.max(1, Math.round(natural / 2 ** level));
}

/**
 * The smallest level whose width still exceeds the on-screen width. Level k is
 * natural/2^k wide, so this is the largest k with natural/2^k > targetW. If the
 * image is not bigger than the target at all, that is level 0.
 */
export function pickMipLevel(naturalW: number, targetW: number): number {
  if (!(naturalW > 0) || !(targetW > 0)) return 0;
  let k = 0;
  while (k < MAX_MIP_LEVEL && naturalW / 2 ** (k + 1) > targetW) k++;
  return k;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

export interface AssetStore {
  /**
   * Hash, dedupe, decode, persist. Resolves with the ref to put in
   * `doc.assets`. Rejects with AssetError for an unsupported type or bytes that
   * fail to decode. Adding bytes already known returns the existing ref and
   * writes nothing.
   */
  addAsset(bytes: Uint8Array, mimeType: string): Promise<AssetRef>;
  /** Make refs from a loaded board (`doc.assets`) resolvable for getBitmap. */
  registerAssets(refs: readonly AssetRef[]): void;
  /** Synchronous, non-blocking. See the module note. */
  getBitmap(id: AssetId, targetWidthPx?: number): ImageBitmap | null;
  /** Called with the asset id whenever a bitmap or mip level lands. */
  subscribe(fn: (id: AssetId) => void): () => void;
  /** Diagnostics and tests: the cache keys currently held, LRU first. */
  cachedKeys(): string[];
  /** Diagnostics: total cached pixels. */
  cachedPixels(): number;
}

export interface AssetStoreOpts {
  sink: AssetSink;
  platform?: AssetPlatform;
  /** Total pixel budget across all cached bitmaps and mips. */
  maxPixels?: number;
}

export const DEFAULT_MAX_PIXELS = 256_000_000;

const baseKey = (id: AssetId) => `${id}#0`;
const levelKey = (id: AssetId, level: number) => `${id}#${level}`;

export function createAssetStore(opts: AssetStoreOpts): AssetStore {
  const sink = opts.sink;
  const platform = opts.platform ?? browserPlatform();
  const maxPixels = opts.maxPixels ?? DEFAULT_MAX_PIXELS;

  /** Known refs, by id. The ext is needed to read the bytes back. */
  const known = new Map<AssetId, AssetRef>();
  /** In-flight adds, so concurrent identical adds share one hash/decode/write. */
  const pendingAdds = new Map<AssetId, Promise<AssetRef>>();
  /** In-flight base decodes and mip generations, keyed by levelKey. */
  const inflight = new Map<string, Promise<ImageBitmap>>();
  /** Keys whose decode failed. Not retried, so a broken asset cannot spin every frame. */
  const failed = new Set<string>();
  const listeners = new Set<(id: AssetId) => void>();

  /** LRU: Map iteration order is insertion order. Touch = delete + re-insert. */
  const cache = new Map<string, ImageBitmap>();
  let pixels = 0;

  const px = (b: ImageBitmap) => b.width * b.height;

  function cacheGet(key: string): ImageBitmap | undefined {
    const bmp = cache.get(key);
    if (bmp) {
      cache.delete(key);
      cache.set(key, bmp);
    }
    return bmp;
  }

  function cachePut(key: string, bmp: ImageBitmap): void {
    const old = cache.get(key);
    if (old) {
      pixels -= px(old);
      cache.delete(key);
      old.close();
    }
    cache.set(key, bmp);
    pixels += px(bmp);
    // Evict least recently used. The entry just inserted sits at the back, so it
    // is only evicted if it alone exceeds the budget; stop before that.
    while (pixels > maxPixels && cache.size > 1) {
      const oldestKey = cache.keys().next().value as string;
      const victim = cache.get(oldestKey) as ImageBitmap;
      cache.delete(oldestKey);
      pixels -= px(victim);
      victim.close();
    }
  }

  function notify(id: AssetId): void {
    for (const fn of Array.from(listeners)) fn(id);
  }

  /** Decode the full-resolution bitmap from the sink, cache it, return it. */
  function ensureBase(id: AssetId): Promise<ImageBitmap> {
    const cached = cacheGet(baseKey(id));
    if (cached) return Promise.resolve(cached);
    const running = inflight.get(baseKey(id));
    if (running) return running;

    const ref = known.get(id);
    const p = (async () => {
      if (!ref) throw new AssetError(`Unknown asset "${id}"`);
      const bytes = await sink.read(id, ref.ext);
      if (!bytes) throw new AssetError(`Asset bytes missing for "${id}"`);
      const bmp =
        ref.ext === 'svg'
          ? await platform.rasteriseSvg(bytes)
          : await platform.decodeRaster(bytes, mimeForExt(ref.ext) ?? 'application/octet-stream');
      cachePut(baseKey(id), bmp);
      notify(id);
      return bmp;
    })();
    inflight.set(baseKey(id), p);
    p.catch(() => failed.add(baseKey(id))).finally(() => inflight.delete(baseKey(id)));
    return p;
  }

  /** Generate mip level k (k >= 1) from the base bitmap, cache it, notify. */
  function startLevel(id: AssetId, k: number): void {
    const key = levelKey(id, k);
    if (inflight.has(key) || failed.has(key)) return;
    const p = ensureBase(id).then(async (base) => {
      const bmp = await platform.resize(base, levelSize(base.width, k), levelSize(base.height, k));
      cachePut(key, bmp);
      notify(id);
      return bmp;
    });
    inflight.set(key, p);
    p.catch(() => failed.add(key)).finally(() => inflight.delete(key));
  }

  async function addAsset(bytes: Uint8Array, mimeType: string): Promise<AssetRef> {
    const ext = extForMime(mimeType); // throws AssetError for anything off the allowlist
    if (bytes.byteLength === 0) throw new AssetError('The image file is empty');

    const id = await sha1Hex(bytes, platform.subtle);
    const existing = known.get(id);
    if (existing) return existing;

    const running = pendingAdds.get(id);
    if (running) return running;

    const work = (async (): Promise<AssetRef> => {
      let bmp: ImageBitmap;
      try {
        bmp =
          ext === 'svg'
            ? await platform.rasteriseSvg(bytes)
            : await platform.decodeRaster(bytes, mimeForExt(ext) ?? mimeType);
      } catch (err) {
        if (err instanceof AssetError) throw err;
        throw new AssetError(`Could not decode this ${ext.toUpperCase()} image`);
      }
      await sink.write(id, ext, bytes);
      const ref: AssetRef = { id, ext, w: bmp.width, h: bmp.height, bytes: bytes.byteLength };
      known.set(id, ref);
      // Keep the decode we just paid for; the first draw should not decode again.
      cachePut(baseKey(id), bmp);
      return ref;
    })();

    pendingAdds.set(id, work);
    try {
      return await work;
    } finally {
      pendingAdds.delete(id);
    }
  }

  function registerAssets(refs: readonly AssetRef[]): void {
    for (const ref of refs) {
      if (!known.has(ref.id)) known.set(ref.id, ref);
    }
  }

  function getBitmap(id: AssetId, targetWidthPx?: number): ImageBitmap | null {
    const ref = known.get(id);
    if (!ref) return null;
    if (failed.has(baseKey(id))) return null;

    const want = pickMipLevel(ref.w, targetWidthPx ?? Infinity);
    const hit = cacheGet(levelKey(id, want));
    if (hit) return hit;

    if (!failed.has(levelKey(id, want))) {
      if (want === 0) void ensureBase(id).catch(() => undefined);
      else startLevel(id, want);
    }

    // Nothing at the wanted level yet: draw the nearest cached level instead,
    // finer first (sharper), then coarser.
    for (let k = want - 1; k >= 0; k--) {
      const b = cacheGet(levelKey(id, k));
      if (b) return b;
    }
    for (let k = want + 1; k <= MAX_MIP_LEVEL; k++) {
      const b = cacheGet(levelKey(id, k));
      if (b) return b;
    }
    return null;
  }

  return {
    addAsset,
    registerAssets,
    getBitmap,
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    cachedKeys() {
      return Array.from(cache.keys());
    },
    cachedPixels() {
      return pixels;
    },
  };
}

// ---------------------------------------------------------------------------
// Process-wide default store
// ---------------------------------------------------------------------------

let defaultStore: AssetStore | null = null;

/** Browser dev uses IndexedDB so pasted images survive a reload; otherwise memory. */
export function defaultAssetSink(): AssetSink {
  return typeof indexedDB !== 'undefined' ? createIndexedDbAssetSink() : createMemoryAssetSink();
}

/** The shared store, created on first use. Wave 4 replaces it via setAssetStore. */
export function getAssetStore(): AssetStore {
  if (!defaultStore) defaultStore = createAssetStore({ sink: defaultAssetSink() });
  return defaultStore;
}

export function setAssetStore(store: AssetStore): void {
  defaultStore = store;
}
