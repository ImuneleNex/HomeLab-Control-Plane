import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { chunkArr } from '../../utils/arrays.js';
import type { TopologyHistoryEntry } from './topology.types.js';

/**
 * Node history (audit trail of field changes) for the topology module.
 * Extracted from topology.service.ts.
 */

export async function listHistory(
  db: Db,
  nodeId: number,
  limit = 100,
): Promise<TopologyHistoryEntry[]> {
  const rows = await db.query<Record<string, unknown>>(
    'SELECT id, node_id, field, old_value, new_value, changed_at FROM topology_history WHERE node_id = ? ORDER BY id DESC LIMIT ?',
    [nodeId, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    nodeId: Number(r.node_id),
    field: String(r.field ?? ''),
    oldValue: String(r.old_value ?? ''),
    newValue: String(r.new_value ?? ''),
    changedAt: String(r.changed_at ?? ''),
  }));
}

export async function recordHistory(
  db: Db,
  nodeId: number,
  field: string,
  oldValue: string,
  newValue: string,
): Promise<void> {
  await db.execute(
    'INSERT INTO topology_history (node_id, field, old_value, new_value, changed_at) VALUES (?, ?, ?, ?, ?)',
    [nodeId, field, oldValue, newValue, nowIso()],
  );
}

/**
 * Insert many history records for one node in a single multi-row INSERT.
 *
 * P3.7: updateNode/updateEdge/updateInterface previously wrote one INSERT
 * per changed field — a drag-and-drop save touches x+y (2 INSERTs) and an
 * edge edit can touch several fields at once. One statement per chunk keeps
 * the history write off the mutation hot path.
 */
export async function recordHistoryBatch(
  db: Db,
  nodeId: number,
  records: Array<{ field: string; oldValue: string; newValue: string }>,
): Promise<void> {
  if (records.length === 0) return;
  const now = nowIso();
  for (const chunk of chunkArr(records, 200)) {
    const params: unknown[] = [];
    for (const r of chunk) params.push(nodeId, r.field, r.oldValue, r.newValue, now);
    await db.execute(
      `INSERT INTO topology_history (node_id, field, old_value, new_value, changed_at)
       VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
      params,
    );
  }
}
