import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { mapInterface } from './topology.mappers.js';
import { recordHistory, recordHistoryBatch } from './topology.history.js';
import type { TopologyInterface } from './topology.types.js';

/**
 * Interface CRUD for topology nodes. Extracted from topology.service.ts;
 * every mutation is recorded in the node history.
 */

const INTERFACE_COLUMNS =
  'id, node_id, name, mac, ip, speed_mbps, status, vlan_id, if_type, created_at, updated_at';

export interface CreateInterfaceInput {
  nodeId: number;
  name: string;
  mac?: string;
  ip?: string;
  speedMbps?: number | null;
  status?: string;
  vlanId?: number | null;
  ifType?: string;
}

export interface UpdateInterfaceInput {
  name?: string;
  mac?: string;
  ip?: string;
  speedMbps?: number | null;
  status?: string;
  vlanId?: number | null;
  ifType?: string;
}

export async function listInterfaces(db: Db, nodeId?: number): Promise<TopologyInterface[]> {
  const rows = await db.query<Record<string, unknown>>(
    nodeId
      ? `SELECT ${INTERFACE_COLUMNS} FROM topology_interfaces WHERE node_id = ? ORDER BY id`
      : `SELECT ${INTERFACE_COLUMNS} FROM topology_interfaces ORDER BY node_id, id`,
    nodeId ? [nodeId] : [],
  );
  return rows.map(mapInterface);
}

export async function getInterface(
  db: Db,
  id: number,
): Promise<TopologyInterface | undefined> {
  const row = await db.queryOne<Record<string, unknown>>(
    `SELECT ${INTERFACE_COLUMNS} FROM topology_interfaces WHERE id = ?`,
    [id],
  );
  return row ? mapInterface(row) : undefined;
}

export async function createInterface(
  db: Db,
  input: CreateInterfaceInput,
): Promise<TopologyInterface> {
  const now = nowIso();
  const rows = await db.query<{ id: number }>(
    `INSERT INTO topology_interfaces (node_id, name, mac, ip, speed_mbps, status, vlan_id, if_type, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [
      input.nodeId,
      input.name,
      input.mac ?? '',
      input.ip ?? '',
      input.speedMbps ?? null,
      input.status ?? 'unknown',
      input.vlanId ?? null,
      input.ifType ?? 'ethernet',
      now,
      now,
    ],
  );
  const id = Number(rows[0]?.id);
  await recordHistory(db, input.nodeId, 'interface.added', '', input.name);
  return (await getInterface(db, id))!;
}

export async function updateInterface(
  db: Db,
  id: number,
  patch: UpdateInterfaceInput,
): Promise<TopologyInterface | undefined> {
  const current = await getInterface(db, id);
  if (!current) return undefined;
  const sets: string[] = [];
  const params: unknown[] = [];
  const changes: Array<{ field: string; oldValue: string; newValue: string }> = [];
  const apply = (key: keyof TopologyInterface, col: string, value: unknown): void => {
    if (value === undefined || value === current[key]) return;
    sets.push(`${col} = ?`);
    params.push(value);
    changes.push({ field: `interface.${key}`, oldValue: String(current[key] ?? ''), newValue: String(value) });
  };
  apply('name', 'name', patch.name);
  apply('mac', 'mac', patch.mac);
  apply('ip', 'ip', patch.ip);
  apply('speedMbps', 'speed_mbps', patch.speedMbps);
  apply('status', 'status', patch.status);
  apply('vlanId', 'vlan_id', patch.vlanId);
  apply('ifType', 'if_type', patch.ifType);
  if (sets.length > 0) {
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);
    await db.execute(`UPDATE topology_interfaces SET ${sets.join(', ')} WHERE id = ?`, params);
    await recordHistoryBatch(db, current.nodeId, changes);
  }
  return getInterface(db, id);
}

export async function deleteInterface(db: Db, id: number): Promise<boolean> {
  const iface = await getInterface(db, id);
  const result = await db.execute('DELETE FROM topology_interfaces WHERE id = ?', [id]);
  if (iface && result.changes > 0) {
    await recordHistory(db, iface.nodeId, 'interface.removed', iface.name, '');
  }
  return result.changes > 0;
}
