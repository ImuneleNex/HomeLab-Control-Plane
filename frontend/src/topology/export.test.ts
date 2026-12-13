import { describe, expect, it } from 'vitest';
import { parseTopologyImport, serializeTopologyJson, buildSvg, buildGraphML } from './export';
import type { TopologyNode, TopologyEdge, TopologyGroup } from '../api/types';

const bundle = {
  format: 'homelab-control-plane/topology',
  version: 1,
  exportedAt: '2026-01-01T00:00:00.000Z',
  nodes: [
    { id: 1, deviceId: null, label: 'core', nodeType: 'router', x: 0, y: 0, color: '#f00' },
    { id: 2, deviceId: 99, label: 'nas', nodeType: 'nas', x: 100, y: 0, color: '' },
    { id: 7, deviceId: null, label: 'ap', nodeType: 'ap', x: 200, y: 50, color: '' },
  ],
  edges: [
    { id: 10, sourceNodeId: 7, targetNodeId: 1, label: '', linkType: 'physical', speedMbps: 1000, confidence: 0.9 },
    { id: 11, sourceNodeId: 1, targetNodeId: 2, label: 'mgmt', linkType: 'logical', speedMbps: null, confidence: 1 },
  ],
  groups: [{ id: 1, name: 'Ядро', description: '', color: '#0f0', nodeIds: [1, 7] }],
};

describe('parseTopologyImport (P1-4)', () => {
  it('preserves the original ids through the round trip', () => {
    const parsed = parseTopologyImport(JSON.stringify(bundle));
    expect(parsed.nodes.map((n) => n.id)).toEqual([1, 2, 7]);
    expect(parsed.edges[0]!.sourceNodeId).toBe(7);
    expect(parsed.edges[0]!.targetNodeId).toBe(1);
    expect(parsed.groups[0]!.nodeIds).toEqual([1, 7]);
  });

  it('round-trips serialize → parse with non-sequential ids', () => {
    const nodes: TopologyNode[] = [
      { id: 1, deviceId: null, label: 'core', nodeType: 'router', x: 0, y: 0, color: '#f00', createdAt: '', updatedAt: '' },
      { id: 2, deviceId: 99, label: 'nas', nodeType: 'nas', x: 100, y: 0, color: '', createdAt: '', updatedAt: '' },
      { id: 7, deviceId: null, label: 'ap', nodeType: 'ap', x: 200, y: 50, color: '', createdAt: '', updatedAt: '' },
    ];
    const edges: TopologyEdge[] = [
      { id: 10, sourceNodeId: 7, targetNodeId: 1, label: '', kind: 'physical', sourceInterface: '', targetInterface: '', speedMbps: 1000, linkType: 'physical', confidence: 0.9, createdAt: '', updatedAt: '' },
      { id: 11, sourceNodeId: 1, targetNodeId: 2, label: 'mgmt', kind: 'logical', sourceInterface: '', targetInterface: '', speedMbps: null, linkType: 'logical', confidence: 1, createdAt: '', updatedAt: '' },
    ];
    const groups: TopologyGroup[] = [
      { id: 1, name: 'Ядро', description: '', color: '#0f0', createdAt: '', updatedAt: '', nodeIds: [1, 7] },
    ];
    const text = serializeTopologyJson(nodes, edges, groups);
    const parsed = parseTopologyImport(text);
    expect(parsed.nodes.map((n) => n.id)).toEqual([1, 2, 7]);
    expect(parsed.edges.map((e) => [e.sourceNodeId, e.targetNodeId])).toEqual([
      [7, 1],
      [1, 2],
    ]);
    expect(parsed.groups[0]!.nodeIds).toEqual([1, 7]);
  });

  it('rejects duplicate node ids', () => {
    const bad = structuredClone(bundle);
    bad.nodes[1]!.id = 1;
    expect(() => parseTopologyImport(JSON.stringify(bad))).toThrow(/дублирующийся id/);
  });

  it('rejects a node without an id', () => {
    const bad = structuredClone(bundle) as { nodes: Array<Record<string, unknown>> };
    delete bad.nodes[0]!.id;
    expect(() => parseTopologyImport(JSON.stringify(bad))).toThrow(/отсутствует корректный id/);
  });

  it('rejects edges referencing unknown nodes before any insert', () => {
    const bad = structuredClone(bundle);
    bad.edges[0]!.sourceNodeId = 999;
    expect(() => parseTopologyImport(JSON.stringify(bad))).toThrow(/ссылается на неизвестный узел/);
  });

  it('rejects groups referencing unknown nodes', () => {
    const bad = structuredClone(bundle);
    bad.groups[0]!.nodeIds = [42];
    expect(() => parseTopologyImport(JSON.stringify(bad))).toThrow(/ссылается на неизвестный узел/);
  });

  it('rejects malformed JSON and foreign formats', () => {
    expect(() => parseTopologyImport('{oops')).toThrow(/не является корректным JSON/);
    expect(() => parseTopologyImport(JSON.stringify({ format: 'other', nodes: [] }))).toThrow(/Незнакомый формат/);
  });

  it('rejects a bundle without nodes', () => {
    const bad = structuredClone(bundle);
    bad.nodes = [];
    expect(() => parseTopologyImport(JSON.stringify(bad))).toThrow(/нет узлов/);
  });

  it('ignores deviceId (nodes are imported as manual)', () => {
    const parsed = parseTopologyImport(JSON.stringify(bundle));
    // deviceId is carried but never used to create device links.
    expect(parsed.nodes[1]!.deviceId).toBe(99);
  });
});

describe('buildSvg bounds (P3-1)', () => {
  it('fits the real node bounds into the canvas instead of doubling it', () => {
    const nodes = [
      {
        id: 'n-1',
        position: { x: 0, y: 0 },
        data: { label: 'a' },
        measured: { width: 160, height: 64 },
      },
      {
        id: 'n-2',
        position: { x: 1000, y: 600 },
        data: { label: 'b' },
        measured: { width: 160, height: 64 },
      },
    ];
    const svg = buildSvg(nodes as never, [], 1600, 1000);
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000"');
    // The graph group transform must exist and be a valid translate+scale.
    expect(svg).toMatch(/<g transform="translate\(-?\d+(\.\d+)?, -?\d+(\.\d+)?\) scale\(0\.\d+\)"/);
  });

  it('returns an empty document for a graph with no nodes', () => {
    const svg = buildSvg([], [], 1600, 1000);
    expect(svg).toContain('<svg');
    expect(svg).not.toContain('<g transform="translate');
  });
});

describe('edge labels in exports (P4.2)', () => {
  const nodes = [
    { id: 'a', position: { x: 0, y: 0 }, data: { label: 'a' } },
    { id: 'b', position: { x: 500, y: 0 }, data: { label: 'b' } },
  ];

  it('renders a React Flow edge label (stored on e.label) into the SVG', () => {
    // React Flow keeps the label on the edge top-level, not inside data — the
    // exporter used to read only data.label and drop every label silently.
    const edges = [{ id: 'e1', source: 'a', target: 'b', label: 'uplink' }];
    const svg = buildSvg(nodes as never, edges as never, 1600, 1000);
    expect(svg).toContain('uplink');
  });

  it('keeps emitting data.label edges for legacy callers', () => {
    const edges = [{ id: 'e1', source: 'a', target: 'b', data: { label: 'mgmt' } }];
    const svg = buildSvg(nodes as never, edges as never, 1600, 1000);
    expect(svg).toContain('mgmt');
  });

  it('writes node coordinates (<y:Geometry>) and edge labels into GraphML', () => {
    const gmlNodes = [
      { id: 'n1', position: { x: 12.4, y: 33.6 }, data: { label: 'router' } },
      { id: 'n2', position: { x: 300, y: 100 }, data: { label: 'nas' } },
    ];
    const gmlEdges = [{ id: 'e1', source: 'n1', target: 'n2', label: 'mgmt', data: { kind: 'logical', speedMbps: 1000 } }];
    const graphml = buildGraphML(gmlNodes as never, gmlEdges as never);
    expect(graphml).toContain('y:Geometry');
    expect(graphml).toContain('x="12.0"');
    expect(graphml).toContain('y="34.0"');
    expect(graphml).toContain('<data key="elabel">mgmt</data>');
    expect(graphml).toContain('<data key="speed">1000</data>');
  });
});
