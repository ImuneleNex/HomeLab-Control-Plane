import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { recordHistory } from './topology.history.js';
import type { TopologyGroup } from './topology.types.js';

/**
 * Group CRUD and node↔group assignments for the topology module. Extracted
 * from topology.service.ts. Event emission stays in the service — these are
 * pure DB operations.
 */

export interface CreateGroupInput {
  name: string;
  description?: string;
  color?: string;
}

export interface UpdateGroupInput {
  name?: string;
  description?: string;
  color?: string;
}

export async function listGroups(db: Db): Promise<TopologyGroup[]> {
  const [groups, assignments] = await Promise.all([
    db.query<Record<string, unknown>>(
      'SELECT id, name, description, color, created_at, updated_at FROM topology_groups ORDER BY name',
    ),
    db.query<Record<string, unknown>>('SELECT node_id, group_id FROM topology_node_groups'),
  ]);
  const byGroup = new Map<number, number[]>();
  for (const a of assignments) {
    const gid = Number(a.group_id);
    const nid = Number(a.node_id);
    byGroup.set(gid, [...(byGroup.get(gid) ?? []), nid]);
  }
  return groups.map((g) => ({
    id: Number(g.id),
    name: String(g.name ?? ''),
    description: String(g.description ?? ''),
    color: String(g.color ?? ''),
    createdAt: String(g.created_at ?? ''),
    updatedAt: String(g.updated_at ?? ''),
    nodeIds: byGroup.get(Number(g.id)) ?? [],
  }));
}

/** Insert a group and return it (with its — initially empty — node list). */
export async function createGroup(db: Db, input: CreateGroupInput): Promise<TopologyGroup> {
  const now = nowIso();
  const rows = await db.query<{ id: number }>(
    `INSERT INTO topology_groups (name, description, color, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?) RETURNING id`,
    [input.name, input.description ?? '', input.color ?? '', now, now],
  );
  const id = Number(rows[0]?.id);
  const groups = await listGroups(db);
  return groups.find((g) => g.id === id)!;
}

export async function updateGroup(
  db: Db,
  id: number,
  patch: UpdateGroupInput,
): Promise<TopologyGroup | undefined> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) { sets.push('name = ?'); params.push(patch.name); }
  if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description); }
  if (patch.color !== undefined) { sets.push('color = ?'); params.push(patch.color); }
  if (sets.length > 0) {
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);
    await db.execute(`UPDATE topology_groups SET ${sets.join(', ')} WHERE id = ?`, params);
  }
  const groups = await listGroups(db);
  return groups.find((g) => g.id === id);
}

export async function deleteGroup(db: Db, id: number): Promise<boolean> {
  const result = await db.execute('DELETE FROM topology_groups WHERE id = ?', [id]);
  return result.changes > 0;
}

export async function assignNodeToGroup(
  db: Db,
  nodeId: number,
  groupId: number,
): Promise<void> {
  // Portable idempotent upsert: ON CONFLICT … DO NOTHING (Postgres) vs
  // INSERT OR IGNORE (SQLite). The PRIMARY KEY (node_id, group_id) from
  // migration 002 backs the conflict target on both engines.
  const sql =
    db.dialect === 'postgres'
      ? 'INSERT INTO topology_node_groups (node_id, group_id) VALUES (?, ?) ON CONFLICT (node_id, group_id) DO NOTHING'
      : 'INSERT OR IGNORE INTO topology_node_groups (node_id, group_id) VALUES (?, ?)';
  await db.execute(sql, [nodeId, groupId]);
  await recordHistory(db, nodeId, 'group.assigned', '', String(groupId));
}

export async function unassignNodeFromGroup(
  db: Db,
  nodeId: number,
  groupId: number,
): Promise<void> {
  await db.execute('DELETE FROM topology_node_groups WHERE node_id = ? AND group_id = ?', [nodeId, groupId]);
  await recordHistory(db, nodeId, 'group.unassigned', String(groupId), '');
}
