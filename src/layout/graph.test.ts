import { describe, expect, it } from 'vitest';
import { createEmptyDoc, createStore } from '@/core/store';
import { createHistory } from '@/core/history';
import type { ArrowShape, GeoShape, Shape } from '@/core/types';
import { installArrowSync } from '@/tools/arrow';
import {
  applyGraphLayout,
  assignLayers,
  breakCycles,
  countCrossings,
  detectTree,
  extractGraph,
  layoutGraph,
  layoutGraphDetailed,
  layoutRadial,
  layoutRadialDetailed,
  reduceCrossings,
  type GraphDirection,
  type GraphEdge,
  type GraphInput,
  type GraphNode,
  type Placed,
} from '@/layout/graph';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function nodes(ids: string[], w = 160, h = 100): GraphNode[] {
  return ids.map((id) => ({ id, w, h }));
}

function edges(...pairs: Array<[string, string]>): GraphEdge[] {
  return pairs.map(([from, to]) => ({ from, to }));
}

function byId(ps: Placed[]): Map<string, Placed> {
  return new Map(ps.map((p) => [p.id, p]));
}

function allFinite(ps: Placed[]): boolean {
  return ps.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
}

function overlaps(g: GraphInput, ps: Placed[]): Array<[string, string]> {
  const pos = byId(ps);
  const bad: Array<[string, string]> = [];
  for (let i = 0; i < g.nodes.length; i++) {
    for (let j = i + 1; j < g.nodes.length; j++) {
      const a = g.nodes[i] as GraphNode;
      const b = g.nodes[j] as GraphNode;
      const pa = pos.get(a.id) as Placed;
      const pb = pos.get(b.id) as Placed;
      if (pa.x < pb.x + b.w && pb.x < pa.x + a.w && pa.y < pb.y + b.h && pb.y < pa.y + a.h) bad.push([a.id, b.id]);
    }
  }
  return bad;
}

/** Deterministic LCG so the "random" graph is the same on every run. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// layering
// ---------------------------------------------------------------------------

describe('layering', () => {
  it('assigns longest-path ranks on a known DAG', () => {
    const ranks = assignLayers({
      nodes: nodes(['a', 'b', 'c', 'd', 'e']),
      edges: edges(['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd'], ['a', 'd'], ['d', 'e']),
    });
    expect(Object.fromEntries(ranks)).toEqual({ a: 0, b: 1, c: 1, d: 2, e: 3 });
  });

  it('keeps layers apart by layerSep and routes long edges around unrelated nodes', () => {
    const g: GraphInput = {
      nodes: nodes(['a', 'b', 'c', 'd']),
      edges: edges(['a', 'b'], ['b', 'c'], ['c', 'd'], ['a', 'd']),
    };
    const res = layoutGraphDetailed(g, { layerSep: 80 });
    const p = byId(res.positions);
    expect((p.get('b') as Placed).y - ((p.get('a') as Placed).y + 100)).toBeCloseTo(80);
    // The a->d edge spans three layers; its dummies push b and c off to the side of it,
    // so the straight a..d corridor is free of other nodes.
    expect(overlaps(g, res.positions)).toEqual([]);
    expect(res.ranks.find((r) => r.id === 'd')?.layer).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// cycles
// ---------------------------------------------------------------------------

describe('cycle breaking', () => {
  it('terminates, yields a DAG, and reports reversed edges in their original direction', () => {
    const g: GraphInput = { nodes: nodes(['a', 'b', 'c']), edges: edges(['a', 'b'], ['b', 'c'], ['c', 'a']) };
    const { dag, reversed } = breakCycles(g);
    expect(reversed).toEqual([{ from: 'c', to: 'a' }]);
    expect(dag).toEqual(edges(['a', 'b'], ['a', 'c'], ['b', 'c']));
    const ranks = assignLayers(g);
    for (const e of dag) expect((ranks.get(e.from) as number) < (ranks.get(e.to) as number)).toBe(true);

    const res = layoutGraphDetailed(g);
    expect(res.reversed).toEqual([{ from: 'c', to: 'a' }]);
    // Output edges keep their original direction; only the flag marks the flip.
    expect(res.edges).toEqual([
      { from: 'a', to: 'b', reversed: false },
      { from: 'b', to: 'c', reversed: false },
      { from: 'c', to: 'a', reversed: true },
    ]);
    expect(allFinite(res.positions)).toBe(true);
  });

  it('survives a fully cyclic graph (complete digraph on 5 nodes)', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const es: GraphEdge[] = [];
    for (const u of ids) for (const v of ids) if (u !== v) es.push({ from: u, to: v });
    const g: GraphInput = { nodes: nodes(ids), edges: es };
    const { dag, reversed } = breakCycles(g);
    expect(dag).toHaveLength(10);
    expect(reversed).toHaveLength(10);
    const res = layoutGraphDetailed(g);
    expect(allFinite(res.positions)).toBe(true);
    expect(overlaps(g, res.positions)).toEqual([]);
    expect(res.edges.filter((e) => e.reversed).length).toBe(10);
  });

  it('survives a two-node mutual cycle and a long ring', () => {
    expect(allFinite(layoutGraph({ nodes: nodes(['a', 'b']), edges: edges(['a', 'b'], ['b', 'a']) }))).toBe(true);
    const ids = Array.from({ length: 30 }, (_, i) => `n${i}`);
    const ring = ids.map((id, i) => ({ from: id, to: ids[(i + 1) % ids.length] as string }));
    const res = layoutGraphDetailed({ nodes: nodes(ids), edges: ring });
    expect(allFinite(res.positions)).toBe(true);
    expect(res.reversed).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// crossings
// ---------------------------------------------------------------------------

describe('crossing reduction', () => {
  it('counts crossings exactly', () => {
    const layers = [
      ['a1', 'a2', 'a3'],
      ['b1', 'b2', 'b3'],
    ];
    expect(countCrossings(layers, edges(['a1', 'b1'], ['a2', 'b2'], ['a3', 'b3']))).toBe(0);
    expect(countCrossings(layers, edges(['a1', 'b3'], ['a2', 'b2'], ['a3', 'b1']))).toBe(3);
    // Shared endpoints do not cross.
    expect(countCrossings(layers, edges(['a1', 'b1'], ['a1', 'b2'], ['a1', 'b3']))).toBe(0);
  });

  it('strictly reduces crossings on a reversed bipartite layering (3 -> 0)', () => {
    const r = reduceCrossings(
      [
        ['a1', 'a2', 'a3'],
        ['b1', 'b2', 'b3'],
      ],
      edges(['a1', 'b3'], ['a2', 'b2'], ['a3', 'b1']),
    );
    expect(r.before).toBe(3);
    expect(r.after).toBe(0);
    expect(r.after).toBeLessThan(r.before);
  });

  it('reduces crossings on a 4-layer graph built to cross', () => {
    const layers = [
      ['a1', 'a2', 'a3', 'a4'],
      ['b1', 'b2', 'b3', 'b4'],
      ['c1', 'c2', 'c3', 'c4'],
    ];
    const es = edges(
      ['a1', 'b4'],
      ['a2', 'b3'],
      ['a3', 'b2'],
      ['a4', 'b1'],
      ['b1', 'c3'],
      ['b2', 'c4'],
      ['b3', 'c1'],
      ['b4', 'c2'],
      ['a1', 'b3'],
      ['a4', 'b2'],
    );
    const r = reduceCrossings(layers, es);
    expect(r.before).toBe(countCrossings(layers, es));
    expect(r.after).toBe(countCrossings(r.layers, es));
    expect(r.after).toBeLessThan(r.before);
    console.info(`[graph test] 3-layer crossing reduction: ${r.before} -> ${r.after}`);
  });

  it('is reflected end-to-end: layoutGraph reports before > after', () => {
    // Input order b1,b2,b3 is the worst initial arrangement for these edges.
    const g: GraphInput = {
      nodes: nodes(['a1', 'a2', 'a3', 'b1', 'b2', 'b3']),
      edges: edges(['a1', 'b3'], ['a1', 'b2'], ['a2', 'b2'], ['a2', 'b1'], ['a3', 'b1']),
    };
    const res = layoutGraphDetailed(g);
    expect(res.crossings).toEqual({ before: 6, after: 0 });
    // The geometry agrees: either mirror image is crossing-free, but the two layers must flip together.
    const p = byId(res.positions);
    const x = (id: string): number => (p.get(id) as Placed).x;
    expect(x('a1') < x('a3')).toBe(x('b3') < x('b1'));
  });

  it('improves a pseudo-random layered graph (deterministic seed)', () => {
    const rnd = lcg(42);
    const layers: string[][] = [];
    for (let r = 0; r < 5; r++) layers.push(Array.from({ length: 8 }, (_, i) => `n${r}_${i}`));
    const es: GraphEdge[] = [];
    for (let r = 0; r < 4; r++) {
      for (const u of layers[r] as string[]) {
        for (let k = 0; k < 2; k++) es.push({ from: u, to: (layers[r + 1] as string[])[Math.floor(rnd() * 8)] as string });
      }
    }
    const r = reduceCrossings(layers, es, 8);
    expect(r.after).toBeLessThan(r.before);
    expect(r.after).toBe(countCrossings(r.layers, es));
    console.info(`[graph test] pseudo-random 5x8 layered graph: ${r.before} -> ${r.after}`);
  });
});

// ---------------------------------------------------------------------------
// coordinates / spacing
// ---------------------------------------------------------------------------

describe('coordinate assignment', () => {
  it('never overlaps nodes of different widths within a layer', () => {
    const widths: Record<string, number> = { r: 100, a: 400, b: 40, c: 220, d: 90, e: 300, f: 60 };
    const g: GraphInput = {
      nodes: Object.keys(widths).map((id) => ({ id, w: widths[id] as number, h: 60 + ((id.charCodeAt(0) * 7) % 50) })),
      edges: edges(['r', 'a'], ['r', 'b'], ['r', 'c'], ['r', 'd'], ['r', 'e'], ['r', 'f'], ['a', 'f'], ['e', 'b']),
    };
    for (const nodeSep of [0, 20, 60]) {
      const res = layoutGraphDetailed(g, { nodeSep });
      const p = byId(res.positions);
      expect(overlaps(g, res.positions)).toEqual([]);
      // Same-layer gaps are at least nodeSep, measured on actual widths.
      const layer1 = ['a', 'c', 'd', 'e'].map((id) => ({ ...(p.get(id) as Placed), w: widths[id] as number }));
      layer1.sort((u, v) => u.x - v.x);
      for (let i = 1; i < layer1.length; i++) {
        const prev = layer1[i - 1] as (typeof layer1)[number];
        const cur = layer1[i] as (typeof layer1)[number];
        expect(cur.x - (prev.x + prev.w)).toBeGreaterThanOrEqual(nodeSep - 1e-6);
      }
    }
  });

  it('centres a parent over its children and straightens a chain', () => {
    const res = layoutGraph({
      nodes: nodes(['a', 'b', 'c', 'd']),
      edges: edges(['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']),
    });
    const p = byId(res.map((r) => r));
    const cx = (id: string): number => (p.get(id) as Placed).x + 80;
    expect(cx('a')).toBeCloseTo((cx('b') + cx('c')) / 2);
    expect(cx('d')).toBeCloseTo((cx('b') + cx('c')) / 2);

    const chain = byId(layoutGraph({ nodes: nodes(['x', 'y', 'z']), edges: edges(['x', 'y'], ['y', 'z']) }));
    expect((chain.get('x') as Placed).x).toBeCloseTo((chain.get('z') as Placed).x);
    expect((chain.get('x') as Placed).x).toBeCloseTo((chain.get('y') as Placed).x);
  });

  it('honours custom spacing', () => {
    const g: GraphInput = { nodes: nodes(['a', 'b', 'c']), edges: edges(['a', 'b'], ['a', 'c']) };
    const p = byId(layoutGraph(g, { layerSep: 250, nodeSep: 90 }));
    expect((p.get('b') as Placed).y - (p.get('a') as Placed).y).toBe(100 + 250);
    expect((p.get('c') as Placed).x - (p.get('b') as Placed).x).toBe(160 + 90);
  });
});

// ---------------------------------------------------------------------------
// directions
// ---------------------------------------------------------------------------

describe('direction', () => {
  const g: GraphInput = {
    nodes: nodes(['a', 'b', 'c', 'd', 'e', 'f'], 100, 100),
    edges: edges(['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd'], ['a', 'd'], ['d', 'e'], ['c', 'f']),
  };
  const run = (direction: GraphDirection): Map<string, Placed> => byId(layoutGraph(g, { direction }));
  const tb = run('TB');
  const dims = (m: Map<string, Placed>): { w: number; h: number } => {
    let w = 0;
    let h = 0;
    for (const p of m.values()) {
      w = Math.max(w, p.x + 100);
      h = Math.max(h, p.y + 100);
    }
    return { w, h };
  };

  it('LR is the transpose of TB', () => {
    const lr = run('LR');
    for (const [id, p] of tb) {
      expect((lr.get(id) as Placed).x).toBeCloseTo(p.y);
      expect((lr.get(id) as Placed).y).toBeCloseTo(p.x);
    }
  });

  it('BT mirrors TB vertically, RL mirrors LR horizontally', () => {
    const bt = run('BT');
    const lr = run('LR');
    const rl = run('RL');
    const { h } = dims(tb);
    const { w } = dims(lr);
    for (const [id, p] of tb) {
      expect((bt.get(id) as Placed).x).toBeCloseTo(p.x);
      expect((bt.get(id) as Placed).y).toBeCloseTo(h - 100 - p.y);
    }
    for (const [id, p] of lr) {
      expect((rl.get(id) as Placed).x).toBeCloseTo(w - 100 - p.x);
      expect((rl.get(id) as Placed).y).toBeCloseTo(p.y);
    }
  });

  it('flows the right way and never overlaps, with non-square nodes in every direction', () => {
    const wide: GraphInput = {
      nodes: [
        { id: 'a', w: 300, h: 40 },
        { id: 'b', w: 50, h: 120 },
        { id: 'c', w: 200, h: 80 },
        { id: 'd', w: 90, h: 90 },
      ],
      edges: edges(['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']),
    };
    for (const d of ['TB', 'BT', 'LR', 'RL'] as const) {
      const ps = layoutGraph(wide, { direction: d });
      expect(overlaps(wide, ps)).toEqual([]);
      const p = byId(ps);
      const a = p.get('a') as Placed;
      const dd = p.get('d') as Placed;
      if (d === 'TB') expect(a.y).toBeLessThan(dd.y);
      if (d === 'BT') expect(a.y).toBeGreaterThan(dd.y);
      if (d === 'LR') expect(a.x).toBeLessThan(dd.x);
      if (d === 'RL') expect(a.x).toBeGreaterThan(dd.x);
    }
  });
});

// ---------------------------------------------------------------------------
// trees and radial
// ---------------------------------------------------------------------------

describe('tree detection and radial layout', () => {
  const tree: GraphInput = {
    nodes: nodes(['root', 'a', 'b', 'c', 'a1', 'a2', 'a3', 'a4', 'b1', 'a2x']),
    edges: edges(
      ['root', 'a'],
      ['root', 'b'],
      ['root', 'c'],
      ['a', 'a1'],
      ['a', 'a2'],
      ['a', 'a3'],
      ['a', 'a4'],
      ['b', 'b1'],
      ['a2', 'a2x'],
    ),
  };

  it('detects a single-rooted tree and rejects non-trees', () => {
    expect(detectTree(tree)).toEqual({ root: 'root', directed: true });
    expect(detectTree({ nodes: nodes(['a']), edges: [] })).toEqual({ root: 'a', directed: true });
    // A diamond has a merge (n edges for n nodes).
    expect(detectTree({ nodes: nodes(['a', 'b', 'c', 'd']), edges: edges(['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']) })).toBeNull();
    // A cycle.
    expect(detectTree({ nodes: nodes(['a', 'b', 'c']), edges: edges(['a', 'b'], ['b', 'c'], ['c', 'a']) })).toBeNull();
    // Forest: disconnected.
    expect(detectTree({ nodes: nodes(['a', 'b', 'c', 'd']), edges: edges(['a', 'b'], ['c', 'd']) })).toBeNull();
    expect(detectTree({ nodes: [], edges: [] })).toBeNull();
    // Duplicate edges and self-loops are ignored.
    expect(detectTree({ nodes: nodes(['a', 'b']), edges: edges(['a', 'b'], ['a', 'b'], ['b', 'b']) })).toEqual({ root: 'a', directed: true });
  });

  it('infers a root for an undirected-style tree', () => {
    const t = detectTree({ nodes: nodes(['x', 'hub', 'y', 'z']), edges: edges(['x', 'hub'], ['y', 'hub'], ['hub', 'z']) });
    expect(t).toEqual({ root: 'hub', directed: false });
  });

  it('gives every child a disjoint wedge nested in its parent, proportional to subtree size', () => {
    const r = layoutRadialDetailed(tree) as NonNullable<ReturnType<typeof layoutRadialDetailed>>;
    expect(r).not.toBeNull();
    const w = new Map(r.wedges.map((x) => [x.id, x]));
    const rootW = w.get('root') as (typeof r.wedges)[number];
    expect(rootW.end - rootW.start).toBeCloseTo(2 * Math.PI);
    expect(rootW.size).toBe(10);

    const kids = new Map<string, string[]>();
    for (const e of tree.edges) kids.set(e.from, [...(kids.get(e.from) ?? []), e.to]);
    for (const [parent, cs] of kids) {
      const pw = w.get(parent) as (typeof r.wedges)[number];
      const sorted = cs.map((c) => w.get(c) as (typeof r.wedges)[number]).sort((a, b) => a.start - b.start);
      let cursor = pw.start;
      for (const c of sorted) {
        expect(c.start).toBeGreaterThanOrEqual(pw.start - 1e-9);
        expect(c.end).toBeLessThanOrEqual(pw.end + 1e-9);
        expect(c.start).toBeGreaterThanOrEqual(cursor - 1e-9); // disjoint
        cursor = c.end;
        // proportional: angle share == subtree-size share among siblings
        const total = sorted.reduce((s, x) => s + x.size, 0);
        expect((c.end - c.start) / (pw.end - pw.start)).toBeCloseTo(c.size / total);
      }
    }
    // The big subtree is not crammed: 'a' (6 nodes) owns more angle than 'c' (1 node).
    const wa = w.get('a') as (typeof r.wedges)[number];
    const wc = w.get('c') as (typeof r.wedges)[number];
    expect(wa.end - wa.start).toBeGreaterThan(5 * (wc.end - wc.start) - 1e-9);
  });

  it('puts the root at the centre, depths on increasing rings, with no overlaps', () => {
    const r = layoutRadialDetailed(tree) as NonNullable<ReturnType<typeof layoutRadialDetailed>>;
    const p = byId(r.positions);
    const centre = (id: string): { x: number; y: number } => {
      const q = p.get(id) as Placed;
      return { x: q.x + 80, y: q.y + 50 };
    };
    const rc = centre('root');
    const dist = (id: string): number => Math.hypot(centre(id).x - rc.x, centre(id).y - rc.y);
    expect(dist('root')).toBeCloseTo(0);
    const ringOf = new Map(r.wedges.map((x) => [x.id, x.depth]));
    for (const [id, depth] of ringOf) expect(dist(id)).toBeCloseTo(r.radii[depth] as number);
    for (let d = 1; d < r.radii.length; d++) expect(r.radii[d] as number).toBeGreaterThan(r.radii[d - 1] as number);
    // Angle of each node lies inside its wedge.
    for (const wd of r.wedges) {
      if (wd.depth === 0) continue;
      const c = centre(wd.id);
      let ang = Math.atan2(c.y - rc.y, c.x - rc.x);
      while (ang < wd.start - 1e-9) ang += 2 * Math.PI;
      expect(ang).toBeLessThanOrEqual(wd.end + 1e-9);
    }
    expect(overlaps(tree, r.positions)).toEqual([]);
  });

  it('does not overlap wide nodes and handles trivial trees', () => {
    const t: GraphInput = {
      nodes: [
        { id: 'r', w: 300, h: 50 },
        { id: 'a', w: 400, h: 40 },
        { id: 'b', w: 30, h: 200 },
        { id: 'c', w: 250, h: 90 },
        { id: 'd', w: 250, h: 90 },
      ],
      edges: edges(['r', 'a'], ['r', 'b'], ['r', 'c'], ['r', 'd']),
    };
    const ps = (layoutRadialDetailed(t) as NonNullable<ReturnType<typeof layoutRadialDetailed>>).positions;
    expect(overlaps(t, ps)).toEqual([]);
    expect(layoutRadial({ nodes: nodes(['solo']), edges: [] })).toEqual([{ id: 'solo', x: 0, y: 0 }]);
    const two = layoutRadialDetailed({ nodes: nodes(['p', 'q']), edges: edges(['p', 'q']) });
    expect(two && allFinite(two.positions)).toBe(true);
  });

  it('layoutRadial falls back to the layered layout for non-trees', () => {
    const g: GraphInput = { nodes: nodes(['a', 'b', 'c']), edges: edges(['a', 'b'], ['b', 'c'], ['c', 'a']) };
    expect(layoutRadialDetailed(g)).toBeNull();
    expect(layoutRadial(g)).toEqual(layoutGraph(g));
  });
});

// ---------------------------------------------------------------------------
// degenerate input
// ---------------------------------------------------------------------------

describe('degenerate graphs', () => {
  it('empty graph', () => {
    const r = layoutGraphDetailed({ nodes: [], edges: [] });
    expect(r.positions).toEqual([]);
    expect(r.crossings).toEqual({ before: 0, after: 0 });
  });

  it('single node sits at the origin', () => {
    expect(layoutGraph({ nodes: nodes(['a']), edges: [] })).toEqual([{ id: 'a', x: 0, y: 0 }]);
  });

  it('self-loop is ignored by the layout', () => {
    const g: GraphInput = { nodes: nodes(['a', 'b']), edges: edges(['a', 'a'], ['a', 'b']) };
    const ps = layoutGraph(g);
    expect(allFinite(ps)).toBe(true);
    expect(byId(ps).get('b')?.y).toBeGreaterThan(byId(ps).get('a')?.y as number);
    // A node whose only edge is a self-loop is isolated.
    const lone = layoutGraphDetailed({ nodes: nodes(['a', 'b', 'c']), edges: edges(['a', 'b'], ['c', 'c']) });
    expect(lone.ranks.find((r) => r.id === 'c')?.layer).toBe(-1);
    expect(allFinite(lone.positions)).toBe(true);
  });

  it('parallel and duplicate edges collapse', () => {
    const g: GraphInput = { nodes: nodes(['a', 'b']), edges: edges(['a', 'b'], ['a', 'b'], ['a', 'b']) };
    const r = layoutGraphDetailed(g);
    expect(r.edges).toHaveLength(1);
    expect(allFinite(r.positions)).toBe(true);
  });

  it('ignores edges to unknown nodes and duplicate node ids', () => {
    const r = layoutGraphDetailed({
      nodes: [...nodes(['a', 'b']), { id: 'a', w: 5, h: 5 }],
      edges: edges(['a', 'ghost'], ['ghost', 'b'], ['a', 'b']),
    });
    expect(r.positions).toHaveLength(2);
    expect(allFinite(r.positions)).toBe(true);
  });

  it('survives zero, negative and non-finite sizes and spacing', () => {
    const r = layoutGraph(
      {
        nodes: [
          { id: 'a', w: 0, h: 0 },
          { id: 'b', w: -5, h: Number.NaN },
          { id: 'c', w: Infinity, h: 10 },
        ],
        edges: edges(['a', 'b'], ['b', 'c']),
      },
      { layerSep: Number.NaN, nodeSep: -3, sweeps: Number.POSITIVE_INFINITY },
    );
    expect(allFinite(r)).toBe(true);
  });

  it('disconnected components are packed side by side without overlap', () => {
    const g: GraphInput = {
      nodes: nodes(['a1', 'a2', 'a3', 'b1', 'b2', 'c1', 'c2', 'c3', 'c4']),
      edges: edges(['a1', 'a2'], ['a1', 'a3'], ['b1', 'b2'], ['c1', 'c2'], ['c2', 'c3'], ['c3', 'c4']),
    };
    const ps = layoutGraph(g);
    expect(allFinite(ps)).toBe(true);
    expect(overlaps(g, ps)).toEqual([]);
    const p = byId(ps);
    const maxX = (ids: string[]): number => Math.max(...ids.map((i) => (p.get(i) as Placed).x + 160));
    const minX = (ids: string[]): number => Math.min(...ids.map((i) => (p.get(i) as Placed).x));
    expect(minX(['b1', 'b2'])).toBeGreaterThanOrEqual(maxX(['a1', 'a2', 'a3']));
    expect(minX(['c1', 'c2', 'c3', 'c4'])).toBeGreaterThanOrEqual(maxX(['b1', 'b2']));
    // Each component starts at the same flow-axis origin.
    expect(p.get('a1')?.y).toBe(0);
    expect(p.get('b1')?.y).toBe(0);
    expect(p.get('c1')?.y).toBe(0);
  });

  it('places isolated nodes in a row below the graph', () => {
    const g: GraphInput = {
      nodes: nodes(['a', 'b', 'x', 'y', 'z']),
      edges: edges(['a', 'b']),
    };
    const p = byId(layoutGraph(g));
    const graphBottom = Math.max((p.get('a') as Placed).y, (p.get('b') as Placed).y) + 100;
    for (const id of ['x', 'y', 'z']) expect((p.get(id) as Placed).y).toBeGreaterThanOrEqual(graphBottom);
    expect(new Set(['x', 'y', 'z'].map((id) => (p.get(id) as Placed).y)).size).toBe(1);
    expect((p.get('y') as Placed).x).toBeGreaterThan((p.get('x') as Placed).x);
    expect(overlaps(g, layoutGraph(g))).toEqual([]);
    // Only isolated nodes: row from the origin.
    const only = layoutGraph({ nodes: nodes(['p', 'q']), edges: [] });
    expect(only[0]).toEqual({ id: 'p', x: 0, y: 0 });
    expect(only[1]?.y).toBe(0);
  });

  it('is deterministic', () => {
    const rnd = lcg(7);
    const ids = Array.from({ length: 25 }, (_, i) => `n${i}`);
    const es: GraphEdge[] = [];
    for (let i = 0; i < 40; i++) es.push({ from: ids[Math.floor(rnd() * 25)] as string, to: ids[Math.floor(rnd() * 25)] as string });
    const g: GraphInput = { nodes: ids.map((id, i) => ({ id, w: 80 + (i % 5) * 40, h: 60 + (i % 3) * 20 })), edges: es };
    const a = layoutGraphDetailed(g);
    const b = layoutGraphDetailed(g);
    expect(a).toEqual(b);
    expect(allFinite(a.positions)).toBe(true);
    expect(overlaps(g, a.positions)).toEqual([]);
  });

  it('copes with a few hundred nodes quickly', () => {
    const rnd = lcg(99);
    const ids = Array.from({ length: 300 }, (_, i) => `n${i}`);
    const es: GraphEdge[] = [];
    for (let i = 1; i < 300; i++) es.push({ from: ids[Math.floor(rnd() * i)] as string, to: ids[i] as string });
    for (let i = 0; i < 100; i++) es.push({ from: ids[Math.floor(rnd() * 300)] as string, to: ids[Math.floor(rnd() * 300)] as string });
    const t0 = Date.now();
    const r = layoutGraphDetailed({ nodes: nodes(ids), edges: es });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(allFinite(r.positions)).toBe(true);
    expect(r.crossings.after).toBeLessThanOrEqual(r.crossings.before);
  });
});

// ---------------------------------------------------------------------------
// store layer
// ---------------------------------------------------------------------------

function setup() {
  const store = createStore(createEmptyDoc());
  const history = createHistory(store);
  installArrowSync(store);
  const geo = (id: string, x: number, y: number, over: Partial<GeoShape> = {}): void => {
    store.transact('seed', (tx) => {
      tx.add({ type: 'geo', id, x, y, w: 160, h: 100, ...over } as Partial<Shape> & Pick<Shape, 'type'>);
    });
  };
  const arrow = (id: string, from: string, to: string, over: Partial<ArrowShape> = {}): void => {
    store.transact('seed', (tx) => {
      tx.add({
        type: 'arrow',
        id,
        start: { kind: 'bound', shape: from, anchor: { x: 0.5, y: 0.5 }, auto: true },
        end: { kind: 'bound', shape: to, anchor: { x: 0.5, y: 0.5 }, auto: true },
        ...over,
      } as Partial<Shape> & Pick<Shape, 'type'>);
    });
  };
  history.clear();
  return { store, history, geo, arrow };
}

describe('applyGraphLayout', () => {
  it('extracts bound arrows between selected shapes and ignores free-point arrows', () => {
    const { store, geo, arrow } = setup();
    geo('a', 0, 0);
    geo('b', 500, 0);
    geo('c', 900, 0);
    arrow('ab', 'a', 'b');
    arrow('free', 'b', 'c', { end: { kind: 'point', x: 1, y: 1 } });
    arrow('bc', 'b', 'c');
    const { graph } = extractGraph(store, ['a', 'b']);
    expect(graph.edges).toEqual([{ from: 'a', to: 'b' }]); // bc leaves the selection, free has a point end
    const all = extractGraph(store, ['a', 'b', 'c']).graph;
    expect(all.edges).toEqual([
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ]);
  });

  it('lays out in one undo entry, preserves the centre, and arrows follow', () => {
    const { store, history, geo, arrow } = setup();
    geo('a', 0, 0);
    geo('b', 1000, 700);
    geo('c', 300, 1500);
    arrow('ab', 'a', 'b');
    arrow('ac', 'a', 'c');
    history.clear();

    const centre = (): { x: number; y: number } => {
      const bs = ['a', 'b', 'c'].map((i) => store.expect(i));
      const x0 = Math.min(...bs.map((s) => s.x));
      const x1 = Math.max(...bs.map((s) => s.x + s.w));
      const y0 = Math.min(...bs.map((s) => s.y));
      const y1 = Math.max(...bs.map((s) => s.y + s.h));
      return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
    };
    const before = centre();
    const routeBefore = JSON.stringify((store.expect('ab') as ArrowShape).route);

    expect(applyGraphLayout(store, history, ['a', 'b', 'c'])).toBe(true);
    expect(history.undoLabel()).toBe('Auto-layout');
    const after = centre();
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
    expect(store.expect('b').y).toBeGreaterThan(store.expect('a').y);

    // Connectors followed without us calling the router.
    const ab = store.expect('ab') as ArrowShape;
    expect(JSON.stringify(ab.route)).not.toBe(routeBefore);
    const b = store.expect('b');
    const end = (ab.route as Array<{ x: number; y: number }>).at(-1) as { x: number; y: number };
    expect(end.x).toBeGreaterThanOrEqual(b.x - 1);
    expect(end.x).toBeLessThanOrEqual(b.x + b.w + 1);
    expect(end.y).toBeGreaterThanOrEqual(b.y - 1);
    expect(end.y).toBeLessThanOrEqual(b.y + b.h + 1);

    // Idempotent: a second run moves nothing and records nothing.
    expect(applyGraphLayout(store, history, ['a', 'b', 'c'])).toBe(false);

    history.undo();
    expect(store.expect('a').x).toBe(0);
    expect(store.expect('b').x).toBe(1000);
    expect(store.expect('c').y).toBe(1500);
    expect(history.canUndo()).toBe(false); // exactly one entry
  });

  it('skips locked and hidden shapes and does nothing for an empty selection', () => {
    const { store, history, geo, arrow } = setup();
    geo('a', 0, 0);
    geo('b', 700, 300);
    geo('locked', 50, 900, { locked: true });
    geo('hidden', 80, 1200, { hidden: true });
    arrow('ab', 'a', 'b');
    arrow('al', 'a', 'locked');
    expect(applyGraphLayout(store, history, [])).toBe(false);
    expect(applyGraphLayout(store, history, ['locked', 'hidden'])).toBe(false);
    applyGraphLayout(store, history, ['a', 'b', 'locked', 'hidden']);
    expect(store.expect('locked').x).toBe(50);
    expect(store.expect('locked').y).toBe(900);
    expect(store.expect('hidden').x).toBe(80);
    expect(store.expect('hidden').y).toBe(1200);
  });

  it('supports radial layout on a tree and carries frame contents along', () => {
    const { store, history, geo, arrow } = setup();
    geo('r', 0, 0);
    geo('a', 900, 40);
    geo('b', 50, 900);
    arrow('ra', 'r', 'a');
    arrow('rb', 'r', 'b');
    expect(applyGraphLayout(store, history, ['r', 'a', 'b'], { layout: 'radial' })).toBe(true);
    const c = (id: string): { x: number; y: number } => ({ x: store.expect(id).x + 80, y: store.expect(id).y + 50 });
    const d1 = Math.hypot(c('a').x - c('r').x, c('a').y - c('r').y);
    const d2 = Math.hypot(c('b').x - c('r').x, c('b').y - c('r').y);
    expect(d1).toBeCloseTo(d2);

    store.transact('seed', (tx) => {
      tx.add({ type: 'frame', id: 'f', x: 2000, y: 0, w: 300, h: 300 });
      tx.add({ type: 'geo', id: 'inner', x: 2050, y: 50, w: 100, h: 100, parent: 'f' });
      tx.add({ type: 'geo', id: 'other', x: 2600, y: 900, w: 100, h: 100 });
    });
    arrow('fo', 'f', 'other');
    const dx0 = store.expect('inner').x - store.expect('f').x;
    const dy0 = store.expect('inner').y - store.expect('f').y;
    expect(applyGraphLayout(store, history, ['f', 'other'])).toBe(true);
    expect(store.expect('inner').x - store.expect('f').x).toBeCloseTo(dx0);
    expect(store.expect('inner').y - store.expect('f').y).toBeCloseTo(dy0);
  });
});
