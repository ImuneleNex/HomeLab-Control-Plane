import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';

export interface TopologyNode {
  id: number;
  deviceId: number | null;
  label: string;
  nodeType: string;
  x: number;
  y: number;
  color: string;
  createdAt: string;
  updatedAt: string;
}

export interface TopologyEdge {
  id: number;
  sourceNodeId: number;
  targetNodeId: number;
  label: string;
  kind: string;
  createdAt: string;
}

export interface TopologySnapshot {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

export class TopologyService {
  constructor(private db: Db) {}

  /** Full topology (nodes + edges). */
  async getSnapshot(): Promise<TopologySnapshot> {
    const [nodes, edges] = await Promise.all([
      this.db.query<Record<string, unknown>>(
        'SELECT id, device_id, label, node_type, x, y, color, created_at, updated_at FROM topology_nodes ORDER BY id',
      ),
      this.db.query<Record<string, unknown>>(
        'SELECT id, source_node_id, target_node_id, label, kind, created_at FROM topology_edges ORDER BY id',
      ),
    ]);
    return {
      nodes: nodes.map(mapNode),
      edges: edges.map((e) => ({
        id: Number(e.id),
        sourceNodeId: Number(e.source_node_id),
        targetNodeId: Number(e.target_node_id),
        label: String(e.label ?? ''),
        kind: String(e.kind ?? 'manual'),
        createdAt: String(e.created_at),
      })),
    };
  }

  /** Ensure every device has a topology node. Returns created node ids. */
  async syncFromDevices(): Promise<number[]> {
    const devices = await this.db.query<{ id: number; name: string; device_type: string }>(
      'SELECT id, name, device_type FROM devices',
    );
    const created: number[] = [];
    for (const d of devices) {
      const existing = await this.db.queryOne<{ id: number }>(
        'SELECT id FROM topology_nodes WHERE device_id = ?',
        [d.id],
      );
      if (existing) continue;
      const now = nowIso();
      const rows = await this.db.query<{ id: number }>(
        `INSERT INTO topology_nodes (device_id, label, node_type, x, y, color, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [d.id, d.name || `device-${d.id}`, d.device_type, randomPos(), randomPos(), '', now, now],
      );
      created.push(Number(rows[0]?.id));
    }
    return created;
  }

  async createNode(input: {
    deviceId?: number | null;
    label: string;
    nodeType?: string;
    x?: number;
    y?: number;
    color?: string;
  }): Promise<TopologyNode> {
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO topology_nodes (device_id, label, node_type, x, y, color, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        input.deviceId ?? null,
        input.label,
        input.nodeType ?? 'device',
        input.x ?? 0,
        input.y ?? 0,
        input.color ?? '',
        now,
        now,
      ],
    );
    return (await this.getNode(Number(rows[0]?.id)))!;
  }

  async updateNode(id: number, patch: { label?: string; x?: number; y?: number; color?: string }): Promise<TopologyNode | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.label !== undefined) { sets.push('label = ?'); params.push(patch.label); }
    if (patch.x !== undefined) { sets.push('x = ?'); params.push(patch.x); }
    if (patch.y !== undefined) { sets.push('y = ?'); params.push(patch.y); }
    if (patch.color !== undefined) { sets.push('color = ?'); params.push(patch.color); }
    if (sets.length === 0) return this.getNode(id);
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);
    await this.db.execute(`UPDATE topology_nodes SET ${sets.join(', ')} WHERE id = ?`, params);
    return this.getNode(id);
  }

  async deleteNode(id: number): Promise<boolean> {
    await this.db.transaction(async (tx) => {
      await tx.execute('DELETE FROM topology_edges WHERE source_node_id = ? OR target_node_id = ?', [id, id]);
      await tx.execute('DELETE FROM topology_nodes WHERE id = ?', [id]);
    });
    return true;
  }

  async createEdge(input: { sourceNodeId: number; targetNodeId: number; label?: string }): Promise<TopologyEdge> {
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO topology_edges (source_node_id, target_node_id, label, kind, created_at)
       VALUES (?, ?, ?, 'manual', ?) RETURNING id`,
      [input.sourceNodeId, input.targetNodeId, input.label ?? '', now],
    );
    const id = Number(rows[0]?.id);
    return {
      id,
      sourceNodeId: input.sourceNodeId,
      targetNodeId: input.targetNodeId,
      label: input.label ?? '',
      kind: 'manual',
      createdAt: now,
    };
  }

  async deleteEdge(id: number): Promise<boolean> {
    const result = await this.db.execute('DELETE FROM topology_edges WHERE id = ?', [id]);
    return result.changes > 0;
  }

  /** Replace node positions in bulk (drag-and-drop layout save). */
  async saveLayout(positions: Array<{ id: number; x: number; y: number }>): Promise<void> {
    const now = nowIso();
    for (const p of positions) {
      await this.db.execute('UPDATE topology_nodes SET x = ?, y = ?, updated_at = ? WHERE id = ?', [
        p.x,
        p.y,
        now,
        p.id,
      ]);
    }
  }

  async getNode(id: number): Promise<TopologyNode | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT id, device_id, label, node_type, x, y, color, created_at, updated_at FROM topology_nodes WHERE id = ?',
      [id],
    );
    return row ? mapNode(row) : undefined;
  }
}

function randomPos(): number {
  return Math.round(80 + Math.random() * 520);
}

function mapNode(row: Record<string, unknown>): TopologyNode {
  return {
    id: Number(row.id),
    deviceId: row.device_id === null ? null : Number(row.device_id),
    label: String(row.label ?? ''),
    nodeType: String(row.node_type ?? 'device'),
    x: Number(row.x ?? 0),
    y: Number(row.y ?? 0),
    color: String(row.color ?? ''),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}
