import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';

/**
 * Bundle import (as produced by the frontend JSON export). Extracted from
 * topology.service.ts.
 */

export interface TopologyImportInput {
  nodes: Array<{ id: number; label: string; nodeType?: string; x?: number; y?: number; color?: string }>;
  edges: Array<{ sourceNodeId: number; targetNodeId: number; label?: string; linkType?: string; speedMbps?: number | null; confidence?: number }>;
  groups: Array<{ name: string; description?: string; color?: string; nodeIds?: number[] }>;
}

export interface TopologyImportResult {
  nodes: number;
  edges: number;
  groups: number;
}

/**
 * Import a topology bundle. Runs in one transaction: full graph validation
 * happens before any insert, so a malformed file never leaves partial rows
 * behind (P1-4, P3-3).
 *
 * `deviceId` from the export is ignored — devices are never imported;
 * imported nodes are always manual (`device_id = NULL`).
 */
export async function importTopologyBundle(
  db: Db,
  input: TopologyImportInput,
): Promise<TopologyImportResult> {
  const nodeIds = input.nodes.map((n) => Number(n.id));
  const uniqueIds = new Set(nodeIds);
  if (nodeIds.length !== uniqueIds.size) throw new Error('Импорт: дублирующиеся id узлов');
  if (nodeIds.some((id) => !Number.isInteger(id))) throw new Error('Импорт: некорректный id узла');
  const nodeIdSet = new Set(nodeIds);
  for (const e of input.edges) {
    if (!nodeIdSet.has(Number(e.sourceNodeId)) || !nodeIdSet.has(Number(e.targetNodeId))) {
      throw new Error(`Импорт: ребро ${e.sourceNodeId}→${e.targetNodeId} ссылается на неизвестный узел`);
    }
  }
  for (const g of input.groups) {
    for (const nid of g.nodeIds ?? []) {
      if (!nodeIdSet.has(Number(nid))) throw new Error(`Импорт: группа «${g.name}» ссылается на неизвестный узел ${nid}`);
    }
  }

  return db.transaction(async (tx) => {
    const now = nowIso();
    const idMap = new Map<number, number>();
    const createdNodeIds: number[] = [];

    for (const n of input.nodes) {
      const rows = await tx.query<{ id: number }>(
        `INSERT INTO topology_nodes
           (device_id, label, node_type, x, y, color, created_at, updated_at)
         VALUES (NULL, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [
          n.label,
          n.nodeType ?? 'device',
          n.x ?? 0,
          n.y ?? 0,
          n.color ?? '',
          now,
          now,
        ],
      );
      const newId = Number(rows[0]?.id);
      idMap.set(Number(n.id), newId);
      createdNodeIds.push(newId);
    }

    let createdEdgeCount = 0;
    for (const e of input.edges) {
      const src = idMap.get(Number(e.sourceNodeId));
      const tgt = idMap.get(Number(e.targetNodeId));
      if (src === undefined || tgt === undefined || src === tgt) continue;
      const kind = e.linkType === 'logical' ? 'logical' : 'physical';
      const label = e.linkType === 'logical' ? (e.label ?? '') : '';
      await tx.execute(
        `INSERT INTO topology_edges
           (source_node_id, target_node_id, label, kind, source_interface, target_interface,
            speed_mbps, link_type, confidence, created_at, updated_at)
         VALUES (?, ?, ?, 'imported', '', '', ?, ?, ?, ?, ?)`,
        [src, tgt, label, e.speedMbps ?? null, kind, e.confidence ?? 1, now, now],
      );
      createdEdgeCount++;
    }

    for (const g of input.groups) {
      const rows = await tx.query<{ id: number }>(
        `INSERT INTO topology_groups (name, description, color, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?) RETURNING id`,
        [g.name, g.description ?? '', g.color ?? '', now, now],
      );
      const groupId = Number(rows[0]?.id);
      for (const nid of g.nodeIds ?? []) {
        const mapped = idMap.get(Number(nid));
        if (mapped === undefined) continue;
        const sql =
          tx.dialect === 'postgres'
            ? 'INSERT INTO topology_node_groups (node_id, group_id) VALUES (?, ?) ON CONFLICT (node_id, group_id) DO NOTHING'
            : 'INSERT OR IGNORE INTO topology_node_groups (node_id, group_id) VALUES (?, ?)';
        await tx.execute(sql, [mapped, groupId]);
      }
    }

    return { nodes: createdNodeIds.length, edges: createdEdgeCount, groups: input.groups.length };
  });
}
