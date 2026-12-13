import type { Edge, Node } from '@xyflow/react';

export type LayoutKind = 'hierarchical' | 'force' | 'circular' | 'manual';

export interface LayoutResult {
  positions: Map<string, { x: number; y: number }>;
  kind: LayoutKind;
}

const SPACING_X = 280;
const SPACING_Y = 140;
const PADDING = 60;

/**
 * Deterministic layout algorithms — no external graph libraries.
 * Each returns absolute positions for every node id.
 */

/** Top-down layered layout: roots first, then their children by depth. */
export function hierarchicalLayout(nodes: Node[], edges: Edge[]): LayoutResult {
  const out: LayoutResult['positions'] = new Map();
  const children = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const n of nodes) indegree.set(n.id, 0);
  for (const e of edges) {
    if (!children.has(e.source)) children.set(e.source, []);
    children.get(e.source)!.push(e.target);
    indegree.set(e.target, (indegree.get(e.target) ?? 0) + 1);
  }
  const byType = new Map<string, number>();
  nodes.forEach((n, i) => byType.set(n.id, i));

  // Kahn's algorithm to assign layers, falling back to insertion order.
  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) if ((indegree.get(n.id) ?? 0) === 0) queue.push(n.id);
  if (queue.length === 0) queue.push(nodes[0]?.id ?? '');
  const remaining = new Map(indegree);
  while (queue.length > 0) {
    const id = queue.shift()!;
    // A node without a layer entry is a root (indegree 0) or an unvisited
    // orphan: pin it at level 0 immediately. Roots are never anyone's child,
    // so without this they would never enter `layer` and the fallback below
    // would re-push the same root forever (infinite loop on any DAG).
    if (!layer.has(id)) layer.set(id, 0);
    const l = layer.get(id) ?? 0;
    for (const child of children.get(id) ?? []) {
      const cl = l + 1;
      if ((layer.get(child) ?? 0) < cl) layer.set(child, cl);
      remaining.set(child, (remaining.get(child) ?? 0) - 1);
      if ((remaining.get(child) ?? 0) === 0) queue.push(child);
    }
    // orphaned / unvisited nodes get pushed at their own level
    if (queue.length === 0) {
      for (const n of nodes) {
        if (!layer.has(n.id)) {
          queue.push(n.id);
          break;
        }
      }
    }
  }

  const perLayer = new Map<number, string[]>();
  for (const n of nodes) {
    const l = layer.get(n.id) ?? 0;
    if (!perLayer.has(l)) perLayer.set(l, []);
    perLayer.get(l)!.push(n.id);
  }
  for (const [l, ids] of perLayer) {
    ids.sort((a, b) => (byType.get(a) ?? 0) - (byType.get(b) ?? 0));
    ids.forEach((id, i) => {
      out.set(id, { x: PADDING + l * SPACING_X, y: PADDING + i * SPACING_Y });
    });
  }
  return { positions: out, kind: 'hierarchical' };
}

/**
 * P3.4: the force pass is O(V²) per iteration (all-pairs repulsion), and it
 * used to always burn a fixed 80 passes on the main thread — a 400-node graph
 * meant ~12.8 M pair computations that froze the tab. Diminish the pass count
 * as the graph grows so the TOTAL work stays bounded; small graphs keep full
 * quality. Monotonic non-increasing, clamped to [8, 80].
 */
export function forceIterationCount(nodeCount: number): number {
  if (nodeCount <= 0) return 0;
  const WORK_BUDGET = 50_000; // ≈ 80 passes at 25 nodes (25² × 80)
  const byWork = Math.floor(WORK_BUDGET / (nodeCount * nodeCount));
  return Math.min(80, Math.max(8, byWork));
}

/** Simple force-directed placement with a few relaxation passes. */
export function forceLayout(nodes: Node[], edges: Edge[]): LayoutResult {
  const out: LayoutResult['positions'] = new Map();
  const pos = new Map<string, { x: number; y: number }>();
  nodes.forEach((n, i) => {
    const cols = Math.ceil(Math.sqrt(nodes.length));
    pos.set(n.id, { x: PADDING + (i % cols) * SPACING_X, y: PADDING + Math.floor(i / cols) * SPACING_Y });
  });
  const adjacency = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!adjacency.has(e.source)) adjacency.set(e.source, new Set());
    if (!adjacency.has(e.target)) adjacency.set(e.target, new Set());
    adjacency.get(e.source)!.add(e.target);
    adjacency.get(e.target)!.add(e.source);
  }

  const REPULSION = 4000;
  const ATTRACTION = 0.12;
  const MAX_DX = 120;
  // P3.4: scale passes by node count so huge graphs don't burn 80 full O(V²)
  // passes synchronously on the main thread.
  const ITERATIONS = forceIterationCount(nodes.length);

  for (let iter = 0; iter < ITERATIONS; iter++) {
    const forces = new Map<string, { x: number; y: number }>();
    for (const n of nodes) forces.set(n.id, { x: 0, y: 0 });
    // repulsion between every pair
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = pos.get(nodes[i]!.id)!;
        const b = pos.get(nodes[j]!.id)!;
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const d2 = Math.max(dx * dx + dy * dy, 1);
        const d = Math.sqrt(d2);
        const f = REPULSION / d2;
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        forces.get(nodes[i]!.id)!.x += fx;
        forces.get(nodes[i]!.id)!.y += fy;
        forces.get(nodes[j]!.id)!.x -= fx;
        forces.get(nodes[j]!.id)!.y -= fy;
      }
    }
    // attraction along edges
    for (const e of edges) {
      const a = pos.get(e.source);
      const b = pos.get(e.target);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const fx = dx * ATTRACTION;
      const fy = dy * ATTRACTION;
      forces.get(e.source)!.x += fx;
      forces.get(e.source)!.y += fy;
      forces.get(e.target)!.x -= fx;
      forces.get(e.target)!.y -= fy;
    }
    for (const n of nodes) {
      const p = pos.get(n.id)!;
      const f = forces.get(n.id)!;
      p.x += clamp(f.x, -MAX_DX, MAX_DX);
      p.y += clamp(f.y, -MAX_DX, MAX_DX);
    }
  }
  // Normalise to non-negative coordinates.
  let minX = Infinity;
  let minY = Infinity;
  for (const p of pos.values()) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
  }
  for (const [id, p] of pos) {
    out.set(id, { x: Math.round(p.x - minX + PADDING), y: Math.round(p.y - minY + PADDING) });
  }
  return { positions: out, kind: 'force' };
}

/** Circle layout: nodes arranged on a ring, edges ignored. */
export function circularLayout(nodes: Node[]): LayoutResult {
  const out: LayoutResult['positions'] = new Map();
  const n = nodes.length;
  const radius = Math.max(240, n * 34);
  const centerX = radius + PADDING;
  const centerY = radius + PADDING;
  nodes.forEach((node, i) => {
    const angle = (2 * Math.PI * i) / Math.max(n, 1) - Math.PI / 2;
    out.set(node.id, {
      x: Math.round(centerX + radius * Math.cos(angle)),
      y: Math.round(centerY + radius * Math.sin(angle)),
    });
  });
  return { positions: out, kind: 'circular' };
}

/** Manual layout: keep current positions (used to cancel an auto layout). */
export function manualLayout(nodes: Node[]): LayoutResult {
  const out: LayoutResult['positions'] = new Map();
  for (const n of nodes) out.set(n.id, { x: n.position.x, y: n.position.y });
  return { positions: out, kind: 'manual' };
}

export function applyLayout(kind: LayoutKind, nodes: Node[], edges: Edge[]): LayoutResult {
  switch (kind) {
    case 'hierarchical':
      return hierarchicalLayout(nodes, edges);
    case 'force':
      return forceLayout(nodes, edges);
    case 'circular':
      return circularLayout(nodes);
    default:
      return manualLayout(nodes);
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}
