import { describe, expect, it } from 'vitest';
import { webcrypto } from 'node:crypto';
import {
  AssetError,
  createAssetStore,
  createMemoryAssetSink,
  extForMime,
  isSupportedMime,
  levelSize,
  MAX_MIP_LEVEL,
  pickMipLevel,
  sha1Hex,
  toHex,
  type AssetPlatform,
  type AssetSink,
} from '@/io/assets';
import { cascadeOffset, centredTopLeft, fitNaturalSize, maxPlacementSize } from '@/tools/image';

/** A stand-in ImageBitmap: only the pieces the store touches. */
function fakeBitmap(width: number, height: number): ImageBitmap & { closed: boolean } {
  const bmp = {
    width,
    height,
    closed: false,
    close() {
      bmp.closed = true;
    },
  };
  return bmp as unknown as ImageBitmap & { closed: boolean };
}

/**
 * Test bytes encode their own dimensions as 16-bit big-endian width and height,
 * then a salt byte so different salts give different hashes.
 */
function makeImage(w: number, h: number, salt = 0): Uint8Array {
  return Uint8Array.of(w >> 8, w & 0xff, h >> 8, h & 0xff, salt);
}
function dimsOf(bytes: Uint8Array): { w: number; h: number } {
  return { w: (bytes[0]! << 8) | bytes[1]!, h: (bytes[2]! << 8) | bytes[3]! };
}

function fakePlatform(): AssetPlatform & { resizes: number; decodes: number } {
  const p = {
    subtle: webcrypto.subtle as unknown as Pick<SubtleCrypto, 'digest'>,
    resizes: 0,
    decodes: 0,
    async decodeRaster(bytes: Uint8Array) {
      p.decodes++;
      const { w, h } = dimsOf(bytes);
      return fakeBitmap(w, h);
    },
    async rasteriseSvg(bytes: Uint8Array) {
      p.decodes++;
      const { w, h } = dimsOf(bytes);
      return fakeBitmap(w, h);
    },
    async resize(_src: ImageBitmap, w: number, h: number) {
      p.resizes++;
      return fakeBitmap(w, h);
    },
  };
  return p;
}

function countingSink(): AssetSink & { writes: number } {
  const inner = createMemoryAssetSink();
  const sink = {
    writes: 0,
    async write(id: string, ext: string, bytes: Uint8Array) {
      sink.writes++;
      return inner.write(id, ext, bytes);
    },
    read(id: string, ext: string) {
      return inner.read(id, ext);
    },
  };
  return sink;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('hashing', () => {
  it('hex-encodes bytes in lower case, zero padded', () => {
    expect(toHex(Uint8Array.of(0x00, 0x0f, 0xa9, 0xff))).toBe('000fa9ff');
  });

  it('produces the known SHA-1 digest of "abc"', async () => {
    const id = await sha1Hex(new TextEncoder().encode('abc'), webcrypto.subtle as unknown as Pick<SubtleCrypto, 'digest'>);
    expect(id).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
  });
});

describe('mime allowlist', () => {
  it('accepts png, jpeg, gif, webp and svg, ignoring parameters and case', () => {
    expect(isSupportedMime('image/png')).toBe(true);
    expect(isSupportedMime('image/jpeg')).toBe(true);
    expect(isSupportedMime('image/gif')).toBe(true);
    expect(isSupportedMime('image/webp')).toBe(true);
    expect(isSupportedMime('image/svg+xml; charset=utf-8')).toBe(true);
    expect(isSupportedMime('IMAGE/PNG')).toBe(true);
  });

  it('rejects everything else', () => {
    expect(isSupportedMime('image/bmp')).toBe(false);
    expect(isSupportedMime('image/jpg')).toBe(false);
    expect(isSupportedMime('application/pdf')).toBe(false);
    expect(isSupportedMime('')).toBe(false);
    expect(() => extForMime('image/tiff')).toThrow(AssetError);
  });

  it('maps each accepted type to its extension', () => {
    expect(extForMime('image/jpeg')).toBe('jpg');
    expect(extForMime('image/svg+xml')).toBe('svg');
  });

  it('refuses to add a disallowed type through the store', async () => {
    const store = createAssetStore({ sink: createMemoryAssetSink(), platform: fakePlatform() });
    await expect(store.addAsset(makeImage(100, 100), 'application/pdf')).rejects.toBeInstanceOf(AssetError);
  });
});

describe('addAsset dedupe', () => {
  it('adding the same bytes twice yields one asset and one write', async () => {
    const sink = countingSink();
    const store = createAssetStore({ sink, platform: fakePlatform() });
    const bytes = makeImage(400, 300, 7);
    const a = await store.addAsset(bytes, 'image/png');
    const b = await store.addAsset(new Uint8Array(bytes), 'image/png');
    expect(b).toEqual(a);
    expect(sink.writes).toBe(1);
    expect(a).toMatchObject({ ext: 'png', w: 400, h: 300, bytes: 5 });
  });

  it('concurrent identical adds share one write', async () => {
    const sink = countingSink();
    const store = createAssetStore({ sink, platform: fakePlatform() });
    const bytes = makeImage(200, 200, 9);
    const [a, b] = await Promise.all([store.addAsset(bytes, 'image/png'), store.addAsset(bytes, 'image/png')]);
    expect(a.id).toBe(b.id);
    expect(sink.writes).toBe(1);
  });

  it('different bytes yield different ids', async () => {
    const store = createAssetStore({ sink: createMemoryAssetSink(), platform: fakePlatform() });
    const a = await store.addAsset(makeImage(100, 100, 1), 'image/png');
    const b = await store.addAsset(makeImage(100, 100, 2), 'image/png');
    expect(a.id).not.toBe(b.id);
  });

  it('empty files are rejected', async () => {
    const store = createAssetStore({ sink: createMemoryAssetSink(), platform: fakePlatform() });
    await expect(store.addAsset(new Uint8Array(0), 'image/png')).rejects.toBeInstanceOf(AssetError);
  });
});

describe('getBitmap and async landing', () => {
  it('returns null for an unknown asset without decoding', () => {
    const platform = fakePlatform();
    const store = createAssetStore({ sink: createMemoryAssetSink(), platform });
    expect(store.getBitmap('nope')).toBeNull();
    expect(platform.decodes).toBe(0);
  });

  it('serves a freshly added asset from cache synchronously', async () => {
    const platform = fakePlatform();
    const store = createAssetStore({ sink: createMemoryAssetSink(), platform });
    const ref = await store.addAsset(makeImage(300, 200), 'image/png');
    const bmp = store.getBitmap(ref.id);
    expect(bmp?.width).toBe(300);
    expect(platform.decodes).toBe(1); // the add-time decode, never repeated
  });

  it('decodes a registered asset on demand and notifies subscribers', async () => {
    const sink = createMemoryAssetSink();
    const writer = createAssetStore({ sink, platform: fakePlatform() });
    const ref = await writer.addAsset(makeImage(500, 400, 3), 'image/png');

    // A fresh store, as after reopening a board: only the doc's refs are known.
    const platform = fakePlatform();
    const store = createAssetStore({ sink, platform });
    store.registerAssets([ref]);
    const seen: string[] = [];
    store.subscribe((id) => seen.push(id));

    expect(store.getBitmap(ref.id)).toBeNull(); // does not block
    await flush();
    expect(store.getBitmap(ref.id)?.width).toBe(500);
    expect(seen).toEqual([ref.id]);
  });

  it('a failed decode is not retried every frame', async () => {
    const sink = createMemoryAssetSink(); // holds no bytes for this ref
    const platform = fakePlatform();
    const store = createAssetStore({ sink, platform });
    store.registerAssets([{ id: 'ghost', ext: 'png', w: 100, h: 100, bytes: 1 }]);
    expect(store.getBitmap('ghost')).toBeNull();
    await flush();
    expect(store.getBitmap('ghost')).toBeNull();
    await flush();
    expect(platform.decodes).toBe(0); // the bytes were missing, so no decode ever ran
  });
});

describe('mip levels', () => {
  it('pickMipLevel chooses the smallest level still wider than the target', () => {
    // natural 4000: level widths 4000, 2000, 1000, 500, 250, 125, ...
    expect(pickMipLevel(4000, 5000)).toBe(0);
    expect(pickMipLevel(4000, 4000)).toBe(0);
    expect(pickMipLevel(4000, 2001)).toBe(0);
    expect(pickMipLevel(4000, 1999)).toBe(1);
    expect(pickMipLevel(4000, 1000)).toBe(1);
    expect(pickMipLevel(4000, 999)).toBe(2);
    expect(pickMipLevel(4000, 500)).toBe(2);
    expect(pickMipLevel(4000, 300)).toBe(3);
    expect(pickMipLevel(4000, 200)).toBe(4);
    expect(pickMipLevel(4000, 100)).toBe(5);
  });

  it('never exceeds the deepest level and falls back to full size for nonsense input', () => {
    expect(pickMipLevel(4000, 0.001)).toBe(MAX_MIP_LEVEL);
    expect(pickMipLevel(4000, 0)).toBe(0);
    expect(pickMipLevel(4000, Number.NaN)).toBe(0);
    expect(pickMipLevel(0, 100)).toBe(0);
  });

  it('levelSize halves and never drops below 1px', () => {
    expect(levelSize(4000, 0)).toBe(4000);
    expect(levelSize(4000, 2)).toBe(1000);
    expect(levelSize(3, 5)).toBe(1);
  });

  it('generates a mip level on demand and serves it once landed', async () => {
    const sink = createMemoryAssetSink();
    const writer = createAssetStore({ sink, platform: fakePlatform() });
    const ref = await writer.addAsset(makeImage(4000, 2000, 5), 'image/png');

    const platform = fakePlatform();
    const store = createAssetStore({ sink, platform });
    store.registerAssets([ref]);

    // Wanted level is 1 (2000 px wide). Nothing is cached, so nothing is returned yet.
    expect(store.getBitmap(ref.id, 1000)).toBeNull();
    await flush();
    // Base has landed; the level-1 resample is started from it and is served next.
    const got = store.getBitmap(ref.id, 1000);
    expect(got).not.toBeNull();
    await flush();
    const mip = store.getBitmap(ref.id, 1000);
    expect(mip?.width).toBe(2000);
    expect(platform.resizes).toBe(1);
  });
});

describe('LRU eviction', () => {
  it('evicts the least recently drawn bitmap when over the pixel budget', async () => {
    const store = createAssetStore({ sink: createMemoryAssetSink(), platform: fakePlatform(), maxPixels: 120 });
    const a = await store.addAsset(makeImage(10, 5, 1), 'image/png'); // 50 px
    const b = await store.addAsset(makeImage(10, 5, 2), 'image/png'); // 50 px, total 100
    expect(store.cachedPixels()).toBe(100);

    store.getBitmap(a.id); // draw A, so B is now the least recently drawn
    const c = await store.addAsset(makeImage(10, 5, 3), 'image/png'); // total 150, over 120

    const keys = store.cachedKeys();
    expect(keys).toContain(`${a.id}#0`);
    expect(keys).toContain(`${c.id}#0`);
    expect(keys).not.toContain(`${b.id}#0`);
    expect(store.cachedPixels()).toBe(100);
  });

  it('closes evicted bitmaps so their memory is released', async () => {
    const store = createAssetStore({ sink: createMemoryAssetSink(), platform: fakePlatform(), maxPixels: 60 });
    const a = await store.addAsset(makeImage(10, 5, 1), 'image/png');
    const aBitmap = store.getBitmap(a.id) as unknown as { closed: boolean };
    await store.addAsset(makeImage(10, 5, 2), 'image/png');
    expect(aBitmap.closed).toBe(true);
  });
});

describe('fit-to-viewport sizing', () => {
  it('keeps an image at natural size when it already fits', () => {
    expect(fitNaturalSize({ w: 100, h: 50 }, 600, 600)).toEqual({ w: 100, h: 50 });
  });

  it('scales a large image down by the tighter axis, keeping aspect ratio', () => {
    expect(fitNaturalSize({ w: 6000, h: 4000 }, 600, 600)).toEqual({ w: 600, h: 400 });
    expect(fitNaturalSize({ w: 1000, h: 4000 }, 600, 600)).toEqual({ w: 150, h: 600 });
  });

  it('never scales up', () => {
    expect(fitNaturalSize({ w: 10, h: 10 }, 1000, 1000)).toEqual({ w: 10, h: 10 });
  });

  it('bounds the placement box by the visible world size at the current zoom', () => {
    expect(maxPlacementSize(1000, 800, 1)).toEqual({ w: 600, h: 480 });
    // Zoomed out to half: twice as much world is visible.
    expect(maxPlacementSize(1000, 800, 0.5)).toEqual({ w: 1200, h: 960 });
  });

  it('cascades successive files diagonally and centres the first on the point', () => {
    expect(cascadeOffset(0)).toBe(0);
    expect(cascadeOffset(2)).toBe(48);
    expect(centredTopLeft({ x: 100, y: 100 }, { w: 40, h: 20 }, 0)).toEqual({ x: 80, y: 90 });
    expect(centredTopLeft({ x: 100, y: 100 }, { w: 40, h: 20 }, 1)).toEqual({ x: 104, y: 114 });
  });
});
