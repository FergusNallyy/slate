/**
 * Graph auto-layout: a layered ("Sugiyama-style") layout for shapes joined by
 * bound arrows, plus a radial variant for single-rooted trees.
 *
 * The algorithm is PURE and knows nothing about the store: it takes
 * `{ nodes: {id,w,h}[], edges: {from,to}[] }` and returns top-left positions.
 * `extractGraph` / `applyGraphLayout` at the bottom are the thin store layer.
 *
 * Pipeline (layered):
 *   1. sanitise (drop unknown ids, self-loops, duplicate edges)
 *   2. cycle breaking   - DFS, reverse back edges (restored in the output)
 *   3. layering         - longest path; long edges get dummy nodes
 *   4. crossing reduction - barycentre sweeps + adjacent transpose, best kept
 *   5. coordinates      - priority method with width-aware separation
 *   6. direction        - laid out once as TB, transformed for BT / LR / RL
 *   Components are laid out independently and packed side by side; nodes with
 *   no edges go in a tidy row below the graph.
 *
 * Determinism: nothing depends on object key order or randomness. Ties are
 * broken by INPUT ORDER of `nodes`, so callers who want the existing visual
 * arrangement to guide the layout should pass nodes sorted by position (which
 * `applyGraphLayout` does).
 *
 * Output coordinates: top-left of each node box, translated so the bounding
 * box of the whole result starts at (0, 0).
 */

import type { Shape, ShapeId } from '@/core/types';
import type { Store } from '@/core/store';
import type { History } from '@/core/history';
import { shapeBounds } from '@/core/navigation';
import { isBindable } from '@/layout/route';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface GraphNode {
  id: string;
  w: number;
  h: number;
}

export interface GraphEdge {
  from: string;
  to: string;
}

export interface GraphInput {
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
}

export type GraphDirection = 'TB' | 'BT' | 'LR' | 'RL';

export interface LayoutOptions {
  /** Flow direction. Default 'TB'. */
  direction?: GraphDirection;
  /** Gap between consecutive layers, world units. */
  layerSep?: number;
  /** Minimum gap between neighbouring nodes in a layer, world units. */
  nodeSep?: number;
  /** Maximum crossing-reduction rounds (down+up). Default 6. */
  sweeps?: number;
}

export interface Placed {
  id: string;
  x: number;
  y: number;
}

export interface LayoutResult {
  /** One entry per node, in input order. */
  positions: Placed[];
  /** Layer (rank) per connected node; isolated nodes are -1. Input order. */
  ranks: Array<{ id: string; layer: number }>;
  /** Unique edges in their ORIGINAL direction, flagged when the cycle breaker flipped them. */
  edges: Array<GraphEdge & { reversed: boolean }>;
  /** The edges that were reversed to break cycles, in original direction. */
  reversed: GraphEdge[];
  /** Edge crossings summed over components, before and after the sweeps. */
  crossings: { before: number; after: number };
}

export const DEFAULT_LAYER_SEP = 100;
export const DEFAULT_NODE_SEP = 60;
const DEFAULT_SWEEPS = 6;
const ISOLATED_ROW_MIN_WIDTH = 1200;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function at<T>(a: readonly T[], i: number): T {
  return a[i] as T;
}

function finite(v: number, fallback: number): number {
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function size(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

interface Resolved {
  direction: GraphDirection;
  layerSep: number;
  nodeSep: number;
  sweeps: number;
}

function resolve(opts: LayoutOptions | undefined): Resolved {
  const o = opts ?? {};
  const sw = o.sweeps === undefined || !Number.isFinite(o.sweeps) ? DEFAULT_SWEEPS : Math.max(0, Math.floor(o.sweeps));
  return {
    direction: o.direction ?? 'TB',
    layerSep: finite(o.layerSep ?? DEFAULT_LAYER_SEP, DEFAULT_LAYER_SEP),
    nodeSep: finite(o.nodeSep ?? DEFAULT_NODE_SEP, DEFAULT_NODE_SEP),
    sweeps: sw,
  };
}

// ---------------------------------------------------------------------------
// Sanitised, index-based graph
// ---------------------------------------------------------------------------

interface Prepared {
  ids: string[];
  w: number[];
  h: number[];
  /** Unique, no self-loops, sorted by (from, to). Indices into ids. */
  edges: Array<[number, number]>;
}

function prepare(graph: GraphInput): Prepared {
  const index = new Map<string, number>();
  const ids: string[] = [];
  const w: number[] = [];
  const h: number[] = [];
  for (const n of graph.nodes) {
    if (index.has(n.id)) continue;
    index.set(n.id, ids.length);
    ids.push(n.id);
    w.push(size(n.w));
    h.push(size(n.h));
  }
  const n = ids.length;
  const seen = new Set<number>();
  const edges: Array<[number, number]> = [];
  for (const e of graph.edges) {
    const u = index.get(e.from);
    const v = index.get(e.to);
    if (u === undefined || v === undefined || u === v) continue;
    const key = u * n + v;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push([u, v]);
  }
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { ids, w, h, edges };
}

// ---------------------------------------------------------------------------
// 2. Cycle breaking
// ---------------------------------------------------------------------------

/**
 * Greedy feedback-arc-set: iterative DFS (roots first, so natural sources stay
 * sources), every edge that points at a node still on the DFS stack is a back
 * edge and is flagged. Always terminates; O(V+E).
 */
function findBackEdges(n: number, edges: ReadonlyArray<readonly [number, number]>): boolean[] {
  const adj: Array<Array<{ v: number; e: number }>> = Array.from({ length: n }, () => []);
  const indeg = new Array<number>(n).fill(0);
  edges.forEach(([u, v], e) => {
    at(adj, u).push({ v, e });
    indeg[v] = at(indeg, v) + 1;
  });
  const reversed = new Array<boolean>(edges.length).fill(false);
  const state = new Array<number>(n).fill(0); // 0 new, 1 on stack, 2 done
  const starts: number[] = [];
  for (let i = 0; i < n; i++) if (at(indeg, i) === 0) starts.push(i);
  for (let i = 0; i < n; i++) if (at(indeg, i) !== 0) starts.push(i);
  for (const s of starts) {
    if (at(state, s) !== 0) continue;
    state[s] = 1;
    const stack: Array<{ u: number; i: number }> = [{ u: s, i: 0 }];
    while (stack.length > 0) {
      const top = at(stack, stack.length - 1);
      const out = at(adj, top.u);
      if (top.i < out.length) {
        const { v, e } = at(out, top.i++);
        const sv = at(state, v);
        if (sv === 1) reversed[e] = true;
        else if (sv === 0) {
          state[v] = 1;
          stack.push({ u: v, i: 0 });
        }
      } else {
        state[top.u] = 2;
        stack.pop();
      }
    }
  }
  return reversed;
}

/** Edges with back edges flipped, deduplicated and sorted: guaranteed acyclic. */
function toDag(
  n: number,
  edges: ReadonlyArray<readonly [number, number]>,
  reversed: readonly boolean[],
): Array<[number, number]> {
  const seen = new Set<number>();
  const dag: Array<[number, number]> = [];
  edges.forEach(([u, v], i) => {
    const [a, b] = at(reversed, i) ? [v, u] : [u, v];
    const key = a * n + b;
    if (seen.has(key)) return;
    seen.add(key);
    dag.push([a, b]);
  });
  dag.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  return dag;
}

/**
 * Break cycles. `dag` is acyclic; `reversed` lists, in ORIGINAL direction, the
 * edges that had to be flipped to get there.
 */
export function breakCycles(graph: GraphInput): { dag: GraphEdge[]; reversed: GraphEdge[] } {
  const p = prepare(graph);
  const flags = findBackEdges(p.ids.length, p.edges);
  const dag = toDag(p.ids.length, p.edges, flags).map(([u, v]) => ({ from: at(p.ids, u), to: at(p.ids, v) }));
  const reversed: GraphEdge[] = [];
  p.edges.forEach(([u, v], i) => {
    if (at(flags, i)) reversed.push({ from: at(p.ids, u), to: at(p.ids, v) });
  });
  return { dag, reversed };
}

// ---------------------------------------------------------------------------
// 3. Layering
// ---------------------------------------------------------------------------

/** Longest-path ranks of a DAG (Kahn order; sources are rank 0). */
function longestPathRanks(n: number, dag: ReadonlyArray<readonly [number, number]>): number[] {
  const out: number[][] = Array.from({ length: n }, () => []);
  const indeg = new Array<number>(n).fill(0);
  for (const [u, v] of dag) {
    at(out, u).push(v);
    indeg[v] = at(indeg, v) + 1;
  }
  const rank = new Array<number>(n).fill(0);
  const queue: number[] = [];
  for (let i = 0; i < n; i++) if (at(indeg, i) === 0) queue.push(i);
  for (let head = 0; head < queue.length; head++) {
    const u = at(queue, head);
    for (const v of at(out, u)) {
      rank[v] = Math.max(at(rank, v), at(rank, u) + 1);
      indeg[v] = at(indeg, v) - 1;
      if (at(indeg, v) === 0) queue.push(v);
    }
  }
  return rank;
}

/** Layer per node id (cycles are broken first). */
export function assignLayers(graph: GraphInput): Map<string, number> {
  const p = prepare(graph);
  const flags = findBackEdges(p.ids.length, p.edges);
  const rank = longestPathRanks(p.ids.length, toDag(p.ids.length, p.edges, flags));
  const m = new Map<string, number>();
  p.ids.forEach((id, i) => m.set(id, at(rank, i)));
  return m;
}

// ---------------------------------------------------------------------------
// 4. Crossing reduction
// ---------------------------------------------------------------------------

/** Items are 0..m-1; `layers[r]` is the left-to-right order of layer r. */
interface Layered {
  layers: number[][];
  up: number[][];
  down: number[][];
}

function positionsOf(layers: readonly (readonly number[])[], m: number): number[] {
  const pos = new Array<number>(m).fill(0);
  for (const layer of layers) layer.forEach((v, k) => (pos[v] = k));
  return pos;
}

/** Crossings between layer r and r+1 via a Fenwick tree over lower positions. */
function crossingsBetween(
  layers: readonly (readonly number[])[],
  down: readonly (readonly number[])[],
  r: number,
  pos: readonly number[],
): number {
  const upper = at(layers, r);
  const lowerLen = at(layers, r + 1).length;
  const tree = new Array<number>(lowerLen + 1).fill(0);
  let inserted = 0;
  let crossings = 0;
  for (const u of upper) {
    const targets = at(down, u)
      .map((v) => at(pos, v))
      .sort((a, b) => a - b);
    for (const pv of targets) {
      // Previously inserted edges whose lower endpoint lies strictly right of pv.
      let le = 0;
      for (let i = pv + 1; i > 0; i -= i & -i) le += at(tree, i);
      crossings += inserted - le;
    }
    for (const pv of targets) {
      for (let i = pv + 1; i <= lowerLen; i += i & -i) tree[i] = at(tree, i) + 1;
      inserted++;
    }
  }
  return crossings;
}

function totalCrossings(L: Layered, layers: readonly (readonly number[])[], m: number): number {
  const pos = positionsOf(layers, m);
  let c = 0;
  for (let r = 0; r + 1 < layers.length; r++) c += crossingsBetween(layers, L.down, r, pos);
  return c;
}

function sweepLayer(order: number[][], r: number, nb: readonly (readonly number[])[], pos: number[]): void {
  const layer = at(order, r);
  const keys = layer.map((v) => {
    const ns = at(nb, v);
    if (ns.length === 0) return Number.NaN;
    let s = 0;
    for (const u of ns) s += at(pos, u);
    return s / ns.length;
  });
  // Nodes without neighbours keep their slot; the rest are sorted into the others.
  const movable = layer
    .map((v, k) => ({ v, k, key: at(keys, k) }))
    .filter((e) => !Number.isNaN(e.key))
    .sort((a, b) => a.key - b.key || a.k - b.k);
  let next = 0;
  const result = layer.slice();
  layer.forEach((_, k) => {
    if (Number.isNaN(at(keys, k))) return;
    result[k] = at(movable, next++).v;
  });
  order[r] = result;
  result.forEach((v, k) => (pos[v] = k));
}

function pairCross(L: Layered, pos: readonly number[], l: number, r: number): number {
  let c = 0;
  for (const nbs of [L.up, L.down]) {
    for (const a of at(nbs, l)) for (const b of at(nbs, r)) if (at(pos, a) > at(pos, b)) c++;
  }
  return c;
}

function transpose(L: Layered, order: number[][], pos: number[]): void {
  for (let pass = 0; pass < 8; pass++) {
    let improved = false;
    for (const layer of order) {
      for (let k = 0; k + 1 < layer.length; k++) {
        const u = at(layer, k);
        const v = at(layer, k + 1);
        if (pairCross(L, pos, v, u) < pairCross(L, pos, u, v)) {
          layer[k] = v;
          layer[k + 1] = u;
          pos[v] = k;
          pos[u] = k + 1;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
}

/**
 * Alternating down/up barycentre sweeps (+ transpose). Keeps the best ordering
 * found and stops at the first round that does not improve on it.
 */
function reduceInternal(L: Layered, m: number, sweeps: number): { layers: number[][]; before: number; after: number } {
  const start = L.layers.map((l) => l.slice());
  const before = totalCrossings(L, start, m);
  let best = start;
  let bestC = before;
  const cur = start.map((l) => l.slice());
  const pos = positionsOf(cur, m);
  for (let round = 0; round < sweeps && bestC > 0; round++) {
    for (let r = 1; r < cur.length; r++) sweepLayer(cur, r, L.up, pos);
    for (let r = cur.length - 2; r >= 0; r--) sweepLayer(cur, r, L.down, pos);
    transpose(L, cur, pos);
    const c = totalCrossings(L, cur, m);
    if (c < bestC) {
      bestC = c;
      best = cur.map((l) => l.slice());
    } else break;
  }
  return { layers: best, before, after: bestC };
}

function layeredFromIds(layers: readonly (readonly string[])[], edges: readonly GraphEdge[]) {
  const idx = new Map<string, number>();
  const items: string[] = [];
  const layerOf: number[] = [];
  const numeric: number[][] = layers.map((layer, r) => {
    const row: number[] = [];
    for (const id of layer) {
      if (idx.has(id)) continue;
      idx.set(id, items.length);
      row.push(items.length);
      items.push(id);
      layerOf.push(r);
    }
    return row;
  });
  const up: number[][] = items.map(() => []);
  const down: number[][] = items.map(() => []);
  for (const e of edges) {
    const a = idx.get(e.from);
    const b = idx.get(e.to);
    if (a === undefined || b === undefined) continue;
    // Only edges between adjacent layers count; orient top -> bottom.
    if (at(layerOf, b) === at(layerOf, a) + 1) {
      at(down, a).push(b);
      at(up, b).push(a);
    } else if (at(layerOf, a) === at(layerOf, b) + 1) {
      at(down, b).push(a);
      at(up, a).push(b);
    }
  }
  const L: Layered = { layers: numeric, up, down };
  return { L, items, m: items.length };
}

/** Number of edge crossings of an explicit layering (edges join adjacent layers). */
export function countCrossings(layers: readonly (readonly string[])[], edges: readonly GraphEdge[]): number {
  const { L, m } = layeredFromIds(layers, edges);
  return totalCrossings(L, L.layers, m);
}

/** Run the sweep heuristic on an explicit layering; returns the best order and the counts. */
export function reduceCrossings(
  layers: readonly (readonly string[])[],
  edges: readonly GraphEdge[],
  sweeps: number = DEFAULT_SWEEPS,
): { layers: string[][]; before: number; after: number } {
  const { L, items, m } = layeredFromIds(layers, edges);
  const r = reduceInternal(L, m, sweeps);
  return { layers: r.layers.map((l) => l.map((i) => at(items, i))), before: r.before, after: r.after };
}

// ---------------------------------------------------------------------------
// 5. Coordinate assignment (priority method)
// ---------------------------------------------------------------------------

function moveInLayer(
  layer: readonly number[],
  k: number,
  delta: number,
  x: number[],
  sep: (a: number, b: number) => number,
  prio: readonly number[],
  p: number,
): void {
  if (Math.abs(delta) < 1e-9) return;
  const s = delta > 0 ? 1 : -1;
  const d = Math.abs(delta);
  let limit = d;
  let slack = 0;
  for (let j = k + s; j >= 0 && j < layer.length; j += s) {
    const a = at(layer, j - s);
    const b = at(layer, j);
    slack += Math.max(0, s * (at(x, b) - at(x, a)) - sep(a, b));
    if (slack >= d) {
      limit = d;
      break;
    }
    if (at(prio, b) >= p) {
      limit = slack;
      break;
    }
  }
  const move = Math.min(d, limit);
  if (move <= 0) return;
  const self = at(layer, k);
  x[self] = at(x, self) + s * move;
  for (let j = k + s; j >= 0 && j < layer.length; j += s) {
    const a = at(layer, j - s);
    const b = at(layer, j);
    const need = at(x, a) + s * sep(a, b);
    if (s * (at(x, b) - need) < 0) x[b] = need;
    else break;
  }
}

type NbMode = 'down' | 'up' | 'both';

function assignCross(
  L: Layered,
  order: readonly (readonly number[])[],
  cw: readonly number[],
  dummy: readonly boolean[],
  nodeSep: number,
): number[] {
  const m = cw.length;
  const sep = (a: number, b: number): number => (at(cw, a) + at(cw, b)) / 2 + nodeSep;
  const x = new Array<number>(m).fill(0);
  for (const layer of order) {
    for (let k = 1; k < layer.length; k++) x[at(layer, k)] = at(x, at(layer, k - 1)) + sep(at(layer, k - 1), at(layer, k));
  }
  const pos = positionsOf(order, m);

  const nbrs = (v: number, mode: NbMode): number[] =>
    mode === 'down' ? at(L.up, v) : mode === 'up' ? at(L.down, v) : [...at(L.up, v), ...at(L.down, v)];

  const pass = (r: number, mode: NbMode): void => {
    const layer = at(order, r);
    const prio = new Array<number>(m).fill(0);
    for (const v of layer) {
      const ns = nbrs(v, mode);
      let p = ns.length;
      if (at(dummy, v)) p += ns.some((u) => at(dummy, u)) ? 1000 : 100;
      prio[v] = p;
    }
    const queue = layer.slice().sort((a, b) => at(prio, b) - at(prio, a) || at(pos, a) - at(pos, b));
    for (const v of queue) {
      const ns = nbrs(v, mode);
      if (ns.length === 0) continue;
      let s = 0;
      for (const u of ns) s += at(x, u);
      moveInLayer(layer, at(pos, v), s / ns.length - at(x, v), x, sep, prio, at(prio, v));
    }
  };

  const R = order.length;
  for (let it = 0; it < 4; it++) {
    for (let r = 1; r < R; r++) pass(r, 'down');
    for (let r = R - 2; r >= 0; r--) pass(r, 'up');
  }
  for (let r = 0; r < R; r++) pass(r, 'both');
  return x;
}

// ---------------------------------------------------------------------------
// Per-component layered layout (canonical frame: cross axis a, flow axis b)
// ---------------------------------------------------------------------------

interface ComponentLayout {
  /** Canonical centres of real nodes, keyed by global index. */
  centres: Array<{ g: number; a: number; b: number }>;
  minA: number;
  maxA: number;
  before: number;
  after: number;
}

function layoutComponent(
  comp: readonly number[],
  prep: Prepared,
  rank: readonly number[],
  dag: ReadonlyArray<readonly [number, number]>,
  crossIsX: boolean,
  o: Resolved,
): ComponentLayout {
  const local = new Map<number, number>();
  const cw: number[] = [];
  const ch: number[] = [];
  const dummy: boolean[] = [];
  const layerOf: number[] = [];
  comp.forEach((g, i) => {
    local.set(g, i);
    cw.push(crossIsX ? at(prep.w, g) : at(prep.h, g));
    ch.push(crossIsX ? at(prep.h, g) : at(prep.w, g));
    dummy.push(false);
    layerOf.push(at(rank, g));
  });
  let maxRank = 0;
  for (const g of comp) maxRank = Math.max(maxRank, at(rank, g));
  const layers: number[][] = Array.from({ length: maxRank + 1 }, () => []);
  comp.forEach((_, i) => at(layers, at(layerOf, i)).push(i));

  const up: number[][] = comp.map(() => []);
  const down: number[][] = comp.map(() => []);
  const link = (a: number, b: number): void => {
    at(down, a).push(b);
    at(up, b).push(a);
  };
  for (const [u, v] of dag) {
    const lu = local.get(u);
    const lv = local.get(v);
    if (lu === undefined || lv === undefined) continue;
    let prev = lu;
    // Dummy nodes carry long edges through the intermediate layers.
    for (let r = at(layerOf, lu) + 1; r < at(layerOf, lv); r++) {
      const d = cw.length;
      cw.push(0);
      ch.push(0);
      dummy.push(true);
      layerOf.push(r);
      up.push([]);
      down.push([]);
      at(layers, r).push(d);
      link(prev, d);
      prev = d;
    }
    link(prev, lv);
  }
  const L: Layered = { layers, up, down };
  const m = cw.length;
  const reduced = reduceInternal(L, m, o.sweeps);
  const x = assignCross(L, reduced.layers, cw, dummy, o.nodeSep);

  // Flow coordinate: layers stack with `layerSep` between their thickest nodes.
  const bAt: number[] = [];
  let cursor = 0;
  reduced.layers.forEach((layer, r) => {
    let thick = 0;
    for (const v of layer) thick = Math.max(thick, at(ch, v));
    if (r > 0) cursor += o.layerSep;
    bAt.push(cursor + thick / 2);
    cursor += thick;
  });

  let minA = Infinity;
  let maxA = -Infinity;
  for (let v = 0; v < m; v++) {
    minA = Math.min(minA, at(x, v) - at(cw, v) / 2);
    maxA = Math.max(maxA, at(x, v) + at(cw, v) / 2);
  }
  const centres = comp.map((g, i) => ({ g, a: at(x, i), b: at(bAt, at(layerOf, i)) }));
  return { centres, minA, maxA, before: reduced.before, after: reduced.after };
}

// ---------------------------------------------------------------------------
// Direction transform
// ---------------------------------------------------------------------------

/** Canonical (cross a, flow b) -> world centre. */
function toWorld(dir: GraphDirection, a: number, b: number): { x: number; y: number } {
  switch (dir) {
    case 'TB':
      return { x: a, y: b };
    case 'BT':
      return { x: a, y: -b };
    case 'LR':
      return { x: b, y: a };
    case 'RL':
      return { x: -b, y: a };
  }
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function connectedComponents(n: number, edges: ReadonlyArray<readonly [number, number]>): number[][] {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (at(parent, r) !== r) r = at(parent, r);
    let c = i;
    while (at(parent, c) !== r) {
      const nx = at(parent, c);
      parent[c] = r;
      c = nx;
    }
    return r;
  };
  for (const [u, v] of edges) {
    const a = find(u);
    const b = find(v);
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
  }
  const groups = new Map<number, number[]>();
  const orderRoots: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let g = groups.get(r);
    if (!g) {
      g = [];
      groups.set(r, g);
      orderRoots.push(r);
    }
    g.push(i);
  }
  return orderRoots.map((r) => groups.get(r) as number[]);
}

// ---------------------------------------------------------------------------
// Public layered layout
// ---------------------------------------------------------------------------

export function layoutGraphDetailed(graph: GraphInput, opts?: LayoutOptions): LayoutResult {
  const o = resolve(opts);
  const prep = prepare(graph);
  const n = prep.ids.length;
  if (n === 0) {
    return { positions: [], ranks: [], edges: [], reversed: [], crossings: { before: 0, after: 0 } };
  }

  const flags = findBackEdges(n, prep.edges);
  const dag = toDag(n, prep.edges, flags);
  const rank = longestPathRanks(n, dag);
  const crossIsX = o.direction === 'TB' || o.direction === 'BT';

  const comps = connectedComponents(n, prep.edges);
  const compOf = new Array<number>(n).fill(0);
  comps.forEach((c, ci) => c.forEach((g) => (compOf[g] = ci)));
  const dagByComp: Array<Array<[number, number]>> = comps.map(() => []);
  for (const e of dag) at(dagByComp, at(compOf, e[0])).push(e);

  const centre = new Array<{ x: number; y: number } | null>(n).fill(null);
  const connected = new Array<boolean>(n).fill(false);
  let cursorA = 0;
  let before = 0;
  let after = 0;
  comps.forEach((comp, ci) => {
    if (comp.length < 2) return; // isolated: handled below
    const res = layoutComponent(comp, prep, rank, at(dagByComp, ci), crossIsX, o);
    const shift = cursorA - res.minA;
    for (const c of res.centres) {
      centre[c.g] = toWorld(o.direction, c.a + shift, c.b);
      connected[c.g] = true;
    }
    cursorA += res.maxA - res.minA + o.nodeSep * 2;
    before += res.before;
    after += res.after;
  });

  // World top-left of connected nodes, normalised so the graph starts at (0,0).
  const pos = new Array<{ x: number; y: number }>(n);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const c = at(centre, i);
    if (!c) continue;
    const x = c.x - at(prep.w, i) / 2;
    const y = c.y - at(prep.h, i) / 2;
    pos[i] = { x, y };
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + at(prep.w, i));
    maxY = Math.max(maxY, y + at(prep.h, i));
  }
  const hasGraph = minX !== Infinity;
  if (hasGraph) {
    for (let i = 0; i < n; i++) {
      const p = pos[i];
      if (p) pos[i] = { x: p.x - minX, y: p.y - minY };
    }
    maxX -= minX;
    maxY -= minY;
  }

  // Isolated nodes: a tidy row (wrapping when wide) below the graph.
  const isolated: number[] = [];
  for (let i = 0; i < n; i++) if (!at(connected, i)) isolated.push(i);
  if (isolated.length > 0) {
    const limit = Math.max(hasGraph ? maxX : 0, ISOLATED_ROW_MIN_WIDTH);
    let x = 0;
    let y = hasGraph ? maxY + o.layerSep : 0;
    let rowH = 0;
    for (const i of isolated) {
      const w = at(prep.w, i);
      if (x > 0 && x + w > limit) {
        x = 0;
        y += rowH + o.nodeSep;
        rowH = 0;
      }
      pos[i] = { x, y };
      x += w + o.nodeSep;
      rowH = Math.max(rowH, at(prep.h, i));
    }
  }

  const reversedEdges: GraphEdge[] = [];
  const allEdges = prep.edges.map(([u, v], i) => {
    const e = { from: at(prep.ids, u), to: at(prep.ids, v), reversed: at(flags, i) };
    if (e.reversed) reversedEdges.push({ from: e.from, to: e.to });
    return e;
  });

  return {
    positions: prep.ids.map((id, i) => {
      const p = at(pos, i);
      return { id, x: p.x, y: p.y };
    }),
    ranks: prep.ids.map((id, i) => ({ id, layer: at(connected, i) ? at(rank, i) : -1 })),
    edges: allEdges,
    reversed: reversedEdges,
    crossings: { before, after },
  };
}

export function layoutGraph(graph: GraphInput, opts?: LayoutOptions): Placed[] {
  return layoutGraphDetailed(graph, opts).positions;
}

// ---------------------------------------------------------------------------
// Tree detection + radial layout
// ---------------------------------------------------------------------------

export interface TreeInfo {
  root: string;
  /** True when edges point away from a unique root; false when the root was inferred. */
  directed: boolean;
}

/**
 * A graph is a tree when it is connected and has exactly n-1 distinct edges
 * (self-loops and duplicate edges are ignored). The root is the unique node
 * with no incoming edge if there is one; otherwise the best-connected node.
 */
export function detectTree(graph: GraphInput): TreeInfo | null {
  const p = prepare(graph);
  const n = p.ids.length;
  if (n === 0) return null;
  if (p.edges.length !== n - 1) return null;
  if (connectedComponents(n, p.edges).length !== 1) return null;
  if (n === 1) return { root: at(p.ids, 0), directed: true };
  const indeg = new Array<number>(n).fill(0);
  const deg = new Array<number>(n).fill(0);
  for (const [u, v] of p.edges) {
    indeg[v] = at(indeg, v) + 1;
    deg[u] = at(deg, u) + 1;
    deg[v] = at(deg, v) + 1;
  }
  const roots: number[] = [];
  for (let i = 0; i < n; i++) if (at(indeg, i) === 0) roots.push(i);
  if (roots.length === 1) return { root: at(p.ids, at(roots, 0)), directed: true };
  let best = 0;
  for (let i = 1; i < n; i++) if (at(deg, i) > at(deg, best)) best = i;
  return { root: at(p.ids, best), directed: false };
}

export interface Wedge {
  id: string;
  depth: number;
  /** Radians; the node's angular wedge is [start, end). */
  start: number;
  end: number;
  /** Nodes in the subtree (the wedge is proportional to this). */
  size: number;
}

export interface RadialResult {
  root: string;
  positions: Placed[];
  wedges: Wedge[];
  /** Radius of each depth's ring (index = depth). */
  radii: number[];
}

/**
 * Radial layout of a tree: root at the centre, each depth on a ring, each
 * child owning an angular wedge proportional to its subtree size. Returns null
 * when the graph is not a tree. Spacing: `layerSep` = gap between rings,
 * `nodeSep` = minimum gap between neighbours on a ring. Direction is ignored.
 */
export function layoutRadialDetailed(graph: GraphInput, opts?: LayoutOptions): RadialResult | null {
  const info = detectTree(graph);
  if (!info) return null;
  const o = resolve(opts);
  const p = prepare(graph);
  const n = p.ids.length;
  const rootIdx = p.ids.indexOf(info.root);

  const adj: number[][] = Array.from({ length: n }, () => []);
  for (const [u, v] of p.edges) {
    at(adj, u).push(v);
    at(adj, v).push(u);
  }
  adj.forEach((a) => a.sort((x, y) => x - y));

  const parent = new Array<number>(n).fill(-1);
  const depth = new Array<number>(n).fill(0);
  const bfs: number[] = [rootIdx];
  const seen = new Array<boolean>(n).fill(false);
  seen[rootIdx] = true;
  const children: number[][] = Array.from({ length: n }, () => []);
  for (let head = 0; head < bfs.length; head++) {
    const u = at(bfs, head);
    for (const v of at(adj, u)) {
      if (at(seen, v)) continue;
      seen[v] = true;
      parent[v] = u;
      depth[v] = at(depth, u) + 1;
      at(children, u).push(v);
      bfs.push(v);
    }
  }
  const sub = new Array<number>(n).fill(1);
  for (let i = bfs.length - 1; i > 0; i--) {
    const v = at(bfs, i);
    sub[at(parent, v)] = at(sub, at(parent, v)) + at(sub, v);
  }

  // Wedges (BFS order guarantees parents are assigned before children).
  const start = new Array<number>(n).fill(0);
  const end = new Array<number>(n).fill(0);
  start[rootIdx] = -Math.PI / 2;
  end[rootIdx] = (3 * Math.PI) / 2;
  for (const u of bfs) {
    const kids = at(children, u);
    if (kids.length === 0) continue;
    let total = 0;
    for (const k of kids) total += at(sub, k);
    let a = at(start, u);
    const span = at(end, u) - at(start, u);
    for (const k of kids) {
      const w = (span * at(sub, k)) / total;
      start[k] = a;
      end[k] = a + w;
      a += w;
    }
  }
  const mid = (i: number): number => (at(start, i) + at(end, i)) / 2;
  const diag = (i: number): number => Math.hypot(at(p.w, i), at(p.h, i));

  // Ring radii: radial clearance from the previous ring, and chord clearance
  // between angular neighbours on the ring (circumscribed circles never touch).
  const maxDepth = at(depth, at(bfs, bfs.length - 1));
  const radii: number[] = [0];
  const ringHalf: number[] = [];
  const byDepth: number[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const v of bfs) at(byDepth, at(depth, v)).push(v);
  for (const ring of byDepth) {
    let half = 0;
    for (const v of ring) half = Math.max(half, diag(v) / 2);
    ringHalf.push(half);
  }
  for (let d = 1; d <= maxDepth; d++) {
    let r = at(radii, d - 1) + at(ringHalf, d - 1) + o.layerSep + at(ringHalf, d);
    const ring = at(byDepth, d)
      .slice()
      .sort((a, b) => mid(a) - mid(b) || a - b);
    if (ring.length > 1) {
      for (let k = 0; k < ring.length; k++) {
        const a = at(ring, k);
        const b = at(ring, (k + 1) % ring.length);
        let delta = Math.abs(mid(b) - mid(a));
        delta = Math.min(delta, 2 * Math.PI - delta);
        if (delta < 1e-9) continue;
        const need = (diag(a) + diag(b)) / 2 + o.nodeSep;
        r = Math.max(r, need / (2 * Math.sin(delta / 2)));
      }
    }
    radii.push(r);
  }

  const centres = p.ids.map((_, i) => {
    const r = at(radii, at(depth, i));
    const t = mid(i);
    return { x: r * Math.cos(t), y: r * Math.sin(t) };
  });
  let minX = Infinity;
  let minY = Infinity;
  centres.forEach((c, i) => {
    minX = Math.min(minX, c.x - at(p.w, i) / 2);
    minY = Math.min(minY, c.y - at(p.h, i) / 2);
  });
  return {
    root: info.root,
    positions: p.ids.map((id, i) => {
      const c = at(centres, i);
      return { id, x: c.x - at(p.w, i) / 2 - minX, y: c.y - at(p.h, i) / 2 - minY };
    }),
    wedges: bfs.map((i) => ({
      id: at(p.ids, i),
      depth: at(depth, i),
      start: at(start, i),
      end: at(end, i),
      size: at(sub, i),
    })),
    radii,
  };
}

/** Radial layout when the graph is a tree; otherwise falls back to the layered layout. */
export function layoutRadial(graph: GraphInput, opts?: LayoutOptions): Placed[] {
  const r = layoutRadialDetailed(graph, opts);
  return r ? r.positions : layoutGraph(graph, opts);
}

// ---------------------------------------------------------------------------
// Store layer
// ---------------------------------------------------------------------------

export type GraphLayoutKind = 'layered' | 'radial' | 'auto';

export interface ApplyGraphLayoutOptions extends LayoutOptions {
  /** 'radial' and 'auto' use the radial layout only when the selection is a tree. Default 'layered'. */
  layout?: GraphLayoutKind;
}

export interface ExtractedGraph {
  graph: GraphInput;
  /** Node shapes by id (current page). */
  shapes: Map<ShapeId, Shape>;
}

function ancestorsOf(store: Store, s: Shape): Shape[] {
  const out: Shape[] = [];
  let cur = s.parent === null ? undefined : store.get(s.parent);
  let guard = 0;
  while (cur && guard++ < 1000) {
    out.push(cur);
    cur = cur.parent === null ? undefined : store.get(cur.parent);
  }
  return out;
}

/**
 * Build the pure graph for `ids`: bindable, unlocked, visible shapes are nodes
 * (a shape riding inside a selected frame is not laid out separately); edges
 * are arrows whose BOTH terminals are bound to nodes. Nodes are ordered by
 * current position so the existing arrangement seeds the layout.
 */
export function extractGraph(
  store: Store,
  ids: readonly ShapeId[],
  direction: GraphDirection = 'TB',
): ExtractedGraph {
  const wanted = new Set<ShapeId>(ids);
  const shapes = new Map<ShapeId, Shape>();
  for (const id of wanted) {
    const s = store.get(id);
    if (!s || s.locked || s.hidden || !isBindable(s)) continue;
    if (ancestorsOf(store, s).some((a) => a.locked || a.hidden || wanted.has(a.id))) continue;
    shapes.set(id, s);
  }
  const horizontalCross = direction === 'TB' || direction === 'BT';
  const sorted = [...shapes.values()]
    .map((s) => ({ s, b: shapeBounds(s) }))
    .sort((p, q) => {
      const [p1, p2, q1, q2] = horizontalCross ? [p.b.x, p.b.y, q.b.x, q.b.y] : [p.b.y, p.b.x, q.b.y, q.b.x];
      return p1 - q1 || p2 - q2 || (p.s.id < q.s.id ? -1 : p.s.id > q.s.id ? 1 : 0);
    });
  const edges: GraphEdge[] = [];
  for (const a of store.ordered()) {
    if (a.type !== 'arrow' || a.locked || a.hidden) continue;
    if (a.start.kind !== 'bound' || a.end.kind !== 'bound') continue;
    if (!shapes.has(a.start.shape) || !shapes.has(a.end.shape)) continue;
    edges.push({ from: a.start.shape, to: a.end.shape });
  }
  return {
    graph: { nodes: sorted.map(({ s, b }) => ({ id: s.id, w: b.w, h: b.h })), edges },
    shapes,
  };
}

/**
 * Auto-layout the selection in ONE undo entry labelled 'Auto-layout'. The
 * selection's overall centre is preserved. Returns false (and writes nothing)
 * when there is nothing to lay out or nothing would move.
 *
 * Bound arrows follow without any call here: `installArrowSync` (tools/arrow.ts)
 * subscribes to the store and re-routes every arrow bound to a shape whose
 * x/y/w/h/rotation changed, including on undo/redo. Those reroutes are
 * ephemeral, so they do not add history entries.
 */
export function applyGraphLayout(
  store: Store,
  history: History,
  ids: readonly ShapeId[],
  opts: ApplyGraphLayoutOptions = {},
): boolean {
  const { graph, shapes } = extractGraph(store, ids, opts.direction ?? 'TB');
  if (graph.nodes.length === 0) return false;

  const kind = opts.layout ?? 'layered';
  const placed =
    kind !== 'layered' && detectTree(graph) !== null ? layoutRadial(graph, opts) : layoutGraph(graph, opts);

  // Current and new overall bounds, to preserve the centre.
  const oldB = new Map<string, ReturnType<typeof shapeBounds>>();
  let oMinX = Infinity;
  let oMinY = Infinity;
  let oMaxX = -Infinity;
  let oMaxY = -Infinity;
  for (const s of shapes.values()) {
    const b = shapeBounds(s);
    oldB.set(s.id, b);
    oMinX = Math.min(oMinX, b.x);
    oMinY = Math.min(oMinY, b.y);
    oMaxX = Math.max(oMaxX, b.x + b.w);
    oMaxY = Math.max(oMaxY, b.y + b.h);
  }
  let nMinX = Infinity;
  let nMinY = Infinity;
  let nMaxX = -Infinity;
  let nMaxY = -Infinity;
  const nodeSize = new Map(graph.nodes.map((n) => [n.id, n] as const));
  for (const pl of placed) {
    const nd = nodeSize.get(pl.id);
    if (!nd) continue;
    nMinX = Math.min(nMinX, pl.x);
    nMinY = Math.min(nMinY, pl.y);
    nMaxX = Math.max(nMaxX, pl.x + nd.w);
    nMaxY = Math.max(nMaxY, pl.y + nd.h);
  }
  const shiftX = (oMinX + oMaxX) / 2 - (nMinX + nMaxX) / 2;
  const shiftY = (oMinY + oMaxY) / 2 - (nMinY + nMaxY) / 2;

  const moves: Array<{ id: ShapeId; dx: number; dy: number }> = [];
  for (const pl of placed) {
    const b = oldB.get(pl.id);
    if (!b) continue;
    const dx = pl.x + shiftX - b.x;
    const dy = pl.y + shiftY - b.y;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) continue;
    moves.push({ id: pl.id, dx, dy });
  }
  if (moves.length === 0) return false;

  history.batch('Auto-layout', () => {
    store.transact('Auto-layout', (tx) => {
      for (const { id, dx, dy } of moves) {
        const s = store.expect(id);
        tx.update(id, { x: s.x + dx, y: s.y + dy } as Partial<Shape>);
        if (s.type !== 'frame') continue;
        // Frames carry their contents: x/y are world coords, so move descendants too.
        for (const d of store.withDescendants(id)) {
          if (d.id === id) continue;
          if (d.type === 'arrow') {
            // Only fully free arrows are shifted here; bound ones are re-routed by arrow sync.
            if (d.start.kind === 'point' && d.end.kind === 'point') {
              tx.update(d.id, {
                x: d.x + dx,
                y: d.y + dy,
                start: { kind: 'point', x: d.start.x + dx, y: d.start.y + dy },
                end: { kind: 'point', x: d.end.x + dx, y: d.end.y + dy },
                route: d.route?.map((q) => ({ x: q.x + dx, y: q.y + dy })),
              } as Partial<Shape>);
            }
            continue;
          }
          tx.update(d.id, { x: d.x + dx, y: d.y + dy } as Partial<Shape>);
        }
      }
    });
  });
  return true;
}
