/**
 * Document store — the single source of truth, and the only legal way to mutate it.
 *
 * STUB. Owned by the `state` agent. Signatures frozen.
 *
 * Design rules that other modules depend on:
 *  - Every mutation happens inside transact(). Direct shape mutation is a bug;
 *    the tile cache and the spatial index learn what changed from the emitted
 *    patches, so a silent mutation shows up as stale pixels.
 *  - transact() is re-entrant-safe but not nested: a nested call joins the outer
 *    transaction rather than starting its own.
 *  - Listeners fire once per transaction, never per patch, so a 2,000-shape tidy
 *    is one notification.
 *  - The store keeps a live spatial index in sync; callers read it, never write it.
 */

import type {
  AssetRef,
  BackgroundStyle,
  Camera,
  Doc,
  Page,
  PageId,
  Patch,
  Shape,
  ShapeId,
  ShapeStyle,
  ShapeType,
  TextProps,
  Transaction,
} from '@/core/types';
