import type { Edge, Node, Viewport } from '@xyflow/react';
import { getNodesBounds, getViewportForBounds } from '@xyflow/react';
import type { TopologyEdge, TopologyGroup, TopologyNode } from '../api/types';
import { typeColor, typeLabel } from './constants';

export type ExportFormat = 'png' | 'svg' | 'json' | 'graphml';

/** Escape XML special characters for SVG/GraphML output. */
function xml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Serialise the topology graph to a portable JSON bundle. */
export function serializeTopologyJson(
  nodes: TopologyNode[],
  edges: TopologyEdge[],
  groups: TopologyGroup[],
): string {
  return JSON.stringify(
    {
      format: 'homelab-control-plane/topology',
      version: 1,
      exportedAt: new Date().toISOString(),
      nodes: nodes.map((n) => ({
        id: n.id,
        deviceId: n.deviceId,
        label: n.label,
        nodeType: n.nodeType,
        x: n.x,
        y: n.y,
        color: n.color,
      })),
      edges: edges.map((e) => ({
        id: e.id,
        sourceNodeId: e.sourceNodeId,
        targetNodeId: e.targetNodeId,
        label: e.label,
        linkType: e.linkType,
        speedMbps: e.speedMbps,
        confidence: e.confidence,
      })),
      groups: groups.map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description,
        color: g.color,
        nodeIds: g.nodeIds,
      })),
    },
    null,
    2,
  );
}

export interface ImportedTopology {
  nodes: Array<{ label: string; nodeType?: string; x?: number; y?: number; color?: string }>;
  edges: Array<{ sourceNodeId: number; targetNodeId: number; label?: string; linkType?: 'physical' | 'logical' }>;
  groups: Array<{ name: string; description?: string; color?: string; nodeIds?: number[] }>;
}

/** Parse an imported topology JSON bundle (validates shape, throws on garbage). */
export function parseTopologyImport(text: string): ImportedTopology {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Файл не является корректным JSON');
  }
  if (typeof data !== 'object' || data === null) throw new Error('Неверная структура файла');
  const d = data as Record<string, unknown>;
  if (d.format !== 'homelab-control-plane/topology') {
    throw new Error('Незнакомый формат — ожидается экспорт из этой системы');
  }
  const nodes = Array.isArray(d.nodes) ? d.nodes : [];
  const edges = Array.isArray(d.edges) ? d.edges : [];
  const groups = Array.isArray(d.groups) ? d.groups : [];
  return {
    nodes: nodes.map((n) => {
      const o = n as Record<string, unknown>;
      return {
        label: String(o.label ?? ''),
        nodeType: o.nodeType ? String(o.nodeType) : undefined,
        x: typeof o.x === 'number' ? o.x : undefined,
        y: typeof o.y === 'number' ? o.y : undefined,
        color: o.color ? String(o.color) : undefined,
      };
    }),
    edges: edges.map((e) => {
      const o = e as Record<string, unknown>;
      const raw = o.linkType ? String(o.linkType) : undefined;
      return {
        sourceNodeId: Number(o.sourceNodeId),
        targetNodeId: Number(o.targetNodeId),
        label: o.label ? String(o.label) : undefined,
        linkType: raw === 'physical' || raw === 'logical' ? raw : undefined,
      };
    }),
    groups: groups.map((g) => {
      const o = g as Record<string, unknown>;
      return {
        name: String(o.name ?? ''),
        description: o.description ? String(o.description) : undefined,
        color: o.color ? String(o.color) : undefined,
        nodeIds: Array.isArray(o.nodeIds) ? o.nodeIds.map(Number) : undefined,
      };
    }),
  };
}

/** Build an SVG document string for the current graph. */
export function buildSvg(
  nodes: Node[],
  edges: Edge[],
  width: number,
  height: number,
): string {
  const { x, y } = getNodesBounds(nodes);
  const bounds = { x: Math.min(x, 0), y: Math.min(y, 0), width: width * 2, height: height * 2 };
  const fit = getViewportForBounds(bounds, width, height, 0.1, 1.5, 0.1);
  const offsetX = (width - (bounds.width * fit.zoom)) / 2 + bounds.x * fit.zoom;
  const offsetY = (height - (bounds.height * fit.zoom)) / 2 + bounds.y * fit.zoom;

  const nodeW = 160;
  const nodeH = 64;
  const edgePath: string[] = [];
  for (const e of edges) {
    const source = nodes.find((n) => n.id === e.source);
    const target = nodes.find((n) => n.id === e.target);
    if (!source || !target) continue;
    const sx = source.position.x + nodeW / 2;
    const sy = source.position.y + nodeH / 2;
    const tx = target.position.x + nodeW / 2;
    const ty = target.position.y + nodeH / 2;
    const mx = (sx + tx) / 2;
    const my = (sy + ty) / 2;
    const d = `M ${sx} ${sy} Q ${mx} ${Math.min(sy, ty) - 40} ${tx} ${ty}`;
    edgePath.push(`<path d="${d}" fill="none" stroke="#8b949e" stroke-width="2" />`);
    const label = (e.data?.label as string) || '';
    if (label) {
      edgePath.push(
        `<text x="${mx}" y="${my - 12}" fill="#8b949e" font-size="10" text-anchor="middle">${xml(label)}</text>`,
      );
    }
  }
  const nodeMarkup: string[] = [];
  for (const n of nodes) {
    const data = n.data as { nodeType?: string; label?: string; color?: string; status?: string; ip?: string };
    const color = data?.color || typeColor(data?.nodeType ?? 'unknown');
    const label = data?.label ?? n.id;
    const status = data?.status ?? 'unknown';
    const dot = status === 'online' ? '#3fb950' : status === 'offline' ? '#f85149' : '#8b949e';
    nodeMarkup.push(`
      <g transform="translate(${n.position.x}, ${n.position.y})">
        <rect x="0" y="0" width="${nodeW}" height="${nodeH}" rx="10" fill="#0d1117"
              stroke="${color}" stroke-width="2" />
        <circle cx="16" cy="16" r="4" fill="${dot}" />
        <text x="26" y="20" fill="#e6edf3" font-size="11" font-weight="600">${xml(label)}</text>
        <text x="26" y="36" fill="#8b949e" font-size="9">${xml(typeLabel(data?.nodeType ?? 'unknown'))}</text>
        ${data?.ip ? `<text x="26" y="50" fill="#484f58" font-size="9">${xml(data.ip)}</text>` : ''}
      </g>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="#0d1117" />
  <g transform="translate(${offsetX}, ${offsetY}) scale(${fit.zoom})">
    ${edgePath.join('\n')}
    ${nodeMarkup.join('\n')}
  </g>
</svg>`;
}

/** Build GraphML (yEd / networkx compatible) for the current graph. */
export function buildGraphML(nodes: Node[], edges: Edge[]): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<graphml xmlns="http://graphml.graphdrawing.org/xmlns" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://graphml.graphdrawing.org/xmlns http://graphml.graphdrawing.org/xmlns/1.0/graphml.xsd">');
  lines.push('  <key id="label" for="node" attr.name="label" attr.type="string"/>');
  lines.push('  <key id="type" for="node" attr.name="type" attr.type="string"/>');
  lines.push('  <key id="kind" for="edge" attr.name="kind" attr.type="string"/>');
  lines.push('  <key id="speed" for="edge" attr.name="speed_mbps" attr.type="int"/>');
  lines.push('  <graph id="topology" edgedefault="undirected">');
  for (const n of nodes) {
    const data = n.data as { nodeType?: string; label?: string };
    lines.push(`    <node id="${xml(n.id)}">`);
    lines.push(`      <data key="label">${xml(data?.label ?? n.id)}</data>`);
    lines.push(`      <data key="type">${xml(data?.nodeType ?? 'unknown')}</data>`);
    lines.push('    </node>');
  }
  for (const e of edges) {
    const data = e.data as { kind?: string; speedMbps?: number | null };
    lines.push(`    <edge source="${xml(e.source)}" target="${xml(e.target)}">`);
    lines.push(`      <data key="kind">${xml(data?.kind ?? 'manual')}</data>`);
    if (data?.speedMbps != null) {
      lines.push(`      <data key="speed">${data.speedMbps}</data>`);
    }
    lines.push('    </edge>');
  }
  lines.push('  </graph>');
  lines.push('</graphml>');
  return lines.join('\n');
}

/** Trigger a browser download of a Blob. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Export the graph as PNG by rasterising the generated SVG into a canvas. */
export async function exportPng(
  nodes: Node[],
  edges: Edge[],
  viewport: Viewport,
  width = 1600,
  height = 1000,
): Promise<void> {
  void viewport; // PNG rasterises from a freshly fitted SVG, not the live viewport
  const svg = buildSvg(nodes, edges, width, height);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Не удалось отрисовать SVG'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas недоступен');
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png');
    });
    downloadBlob(pngBlob, `topology-${Date.now()}.png`);
  } finally {
    URL.revokeObjectURL(url);
  }
}
