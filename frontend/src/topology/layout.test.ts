import { describe, expect, it } from 'vitest';
import type { Edge, Node } from '@xyflow/react';
import { hierarchicalLayout, forceLayout, forceIterationCount } from './layout';

/**
 * Regression tests for the hierarchical layout infinite loop: root nodes
 * (indegree 0) never received a `layer` entry, so the "unvisited node"
 * fallback re-pushed the same root forever and froze the tab. Every graph
 * below must terminate and position ALL nodes.
 */

const node = (id: string): Node => ({ id, position: { x: 0, y: 0 }, data: {} }) as Node;

const edge = (id: string, source: string, target: string): Edge =>
  ({ id, source, target }) as Edge;

describe('hierarchicalLayout (regression: infinite loop on rooted graphs)', () => {
  it('terminates and positions every node of a simple chain A→B→C', () => {
    const nodes = ['a', 'b', 'c'].map(node);
    const edges = [edge('e1', 'a', 'b'), edge('e2', 'b', 'c')];
    const result = hierarchicalLayout(nodes, edges);
    expect(result.positions.size).toBe(3);
    for (const n of nodes) expect(result.positions.has(n.id)).toBe(true);
  });

  it('terminates on a branching tree (the classic topology shape)', () => {
    // router → switch → {server, nas}, router → ap
    const nodes = ['router', 'sw', 'srv', 'nas', 'ap'].map(node);
    const edges = [
      edge('e1', 'router', 'sw'),
      edge('e2', 'sw', 'srv'),
      edge('e3', 'sw', 'nas'),
      edge('e4', 'router', 'ap'),
    ];
    const result = hierarchicalLayout(nodes, edges);
    expect(result.positions.size).toBe(5);
    // Depth must increase along edges: router(0) < sw(1) < srv/nas(2).
    const p = result.positions;
    expect(p.get('router')!.x).toBeLessThan(p.get('sw')!.x);
    expect(p.get('sw')!.x).toBeLessThan(p.get('srv')!.x);
    expect(p.get('sw')!.x).toBeLessThan(p.get('nas')!.x);
    expect(p.get('router')!.x).toBeLessThan(p.get('ap')!.x);
  });

  it('terminates on a single node with no edges', () => {
    const result = hierarchicalLayout([node('solo')], []);
    expect(result.positions.size).toBe(1);
    expect(result.positions.has('solo')).toBe(true);
  });

  it('terminates on an empty graph', () => {
    const result = hierarchicalLayout([], []);
    expect(result.positions.size).toBe(0);
  });

  it('terminates on several disconnected components', () => {
    const nodes = ['a', 'b', 'c', 'd', 'e'].map(node);
    const edges = [edge('e1', 'a', 'b'), edge('e2', 'c', 'd')]; // 'e' isolated
    const result = hierarchicalLayout(nodes, edges);
    expect(result.positions.size).toBe(5);
    for (const n of nodes) expect(result.positions.has(n.id)).toBe(true);
  });

  it('terminates on a cycle (no indegree-0 node at all)', () => {
    const nodes = ['a', 'b', 'c'].map(node);
    const edges = [edge('e1', 'a', 'b'), edge('e2', 'b', 'c'), edge('e3', 'c', 'a')];
    const result = hierarchicalLayout(nodes, edges);
    expect(result.positions.size).toBe(3);
  });

  it('terminates on a larger DAG (100 nodes, 200 edges)', () => {
    const nodes = Array.from({ length: 100 }, (_, i) => node(`n${i}`));
    const edges: Edge[] = [];
    for (let i = 0; i < 200; i++) {
      const source = `n${(i * 7) % 100}`;
      const target = `n${(i * 3 + 1) % 100}`;
      if (source !== target) edges.push(edge(`e${i}`, source, target));
    }
    const result = hierarchicalLayout(nodes, edges);
    expect(result.positions.size).toBe(100);
  });
});

describe('forceLayout (P3.4: iteration count scales with graph size)', () => {
  it('keeps the full 80 passes for small graphs', () => {
    expect(forceIterationCount(1)).toBe(80);
    expect(forceIterationCount(25)).toBe(80);
  });

  it('is monotonic non-increasing and clamped to [8, 80]', () => {
    const sizes = [10, 25, 50, 100, 200, 400, 800, 1500];
    const counts = sizes.map(forceIterationCount);
    for (let i = 1; i < counts.length; i++) {
      expect(counts[i]!).toBeLessThanOrEqual(counts[i - 1]!);
    }
    for (let v = 1; v <= 2000; v += 7) {
      const c = forceIterationCount(v);
      expect(c).toBeGreaterThanOrEqual(8);
      expect(c).toBeLessThanOrEqual(80);
    }
  });

  it('drops far below 80 passes for a large graph (bounded total work)', () => {
    expect(forceIterationCount(400)).toBeLessThan(80);
    // Work ≈ size² × passes stays bounded: 200 nodes × its pass count must be
    // no worse than the legacy 80 passes on 100 nodes.
    const work200 = 200 * 200 * forceIterationCount(200);
    const work100 = 100 * 100 * 80;
    expect(work200).toBeLessThanOrEqual(work100 * 2);
  });

  it('still positions EVERY node on a large graph (terminates, no orphan)', () => {
    const nodes = Array.from({ length: 400 }, (_, i) => node(`n${i}`));
    const result = forceLayout(nodes, []);
    expect(result.positions.size).toBe(400);
    for (const n of nodes) expect(result.positions.has(n.id)).toBe(true);
  });
});
