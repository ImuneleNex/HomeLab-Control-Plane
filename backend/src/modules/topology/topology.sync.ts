import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { chunkArr } from '../../utils/arrays.js';
import { randomPos } from './topology.mappers.js';

/**
 * Device → topology-node inventory reconciliation. Extracted from
 * topology.service.ts so the background sync loop and the explicit
 * POST /api/topology/sync share one implementation.
 */

/** Ensure every device has a topology node; drop orphaned nodes and edges. */
export async function syncNodesFromDevices(db: Db): Promise<number[]> {
  return db.transaction(async (tx) => {
    const devices = await tx.query<{ id: number; name: string; device_type: string; type_source: string }>(
      'SELECT id, name, device_type, type_source FROM devices',
    );
    const existing = await tx.query<Record<string, unknown>>(
      'SELECT id, device_id, label, node_type, hidden, type_source, label_source FROM topology_nodes WHERE device_id IS NOT NULL',
    );
    const byDevice = new Map<number, Record<string, unknown>>();
    for (const n of existing) byDevice.set(Number(n.device_id), n);

    // P2.8: no silent orphan cleanup here. A node whose device was deleted
    // stays visible (device: null) until the user removes it explicitly via
    // DELETE /api/topology/nodes/:id — auto-deleting user-visible nodes was
    // silent data loss. `deviceIds` is no longer needed for pruning.

    const now = nowIso();

    // P3.5: batch-create nodes for devices without one (hidden nodes stay
    // hidden — never resurrect, never refresh) with ONE multi-row INSERT per
    // chunk instead of one INSERT per device. syncFromDevices runs on every
    // /api/topology cache miss, so the per-device loop was the last N+1.
    const missing: Array<{ id: number; name: string; deviceType: string }> = [];
    for (const d of devices) {
      const node = byDevice.get(Number(d.id));
      if (node && Number(node.hidden ?? 0) === 1) continue;
      if (!node) missing.push({ id: Number(d.id), name: d.name || `device-${d.id}`, deviceType: d.device_type });
    }
    const created: number[] = [];
    for (const chunk of chunkArr(missing, 200)) {
      const rows = await tx.query<{ id: number }>(
        `INSERT INTO topology_nodes (device_id, label, node_type, x, y, color, created_at, updated_at)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')} RETURNING id`,
        chunk.flatMap((m) => [m.id, m.name, m.deviceType, randomPos(), randomPos(), '', now, now]),
      );
      for (const r of rows) created.push(Number(r.id));
    }

    // P3.5: batch-refresh type/label only when the user hasn't overridden
    // them on the node — unless the type was explicitly set on the DEVICE
    // (Devices tab), in which case the device is the authority and the node
    // must follow. One CASE-UPDATE per chunk replaces the per-node loop.
    const typeChanged: Array<{ id: number; nodeType: string }> = [];
    const labelChanged: Array<{ id: number; label: string }> = [];
    for (const d of devices) {
      const node = byDevice.get(Number(d.id));
      if (!node || Number(node.hidden ?? 0) === 1) continue;
      const nodeId = Number(node.id);
      const typeDiff =
        String(node.node_type ?? '') !== String(d.device_type ?? '') &&
        (String(node.type_source ?? 'auto') === 'auto' || String(d.type_source ?? '') === 'manual');
      const labelDiff =
        String(node.label ?? '') !== String(d.name ?? '') &&
        String(node.label_source ?? 'auto') === 'auto';
      if (typeDiff) typeChanged.push({ id: nodeId, nodeType: d.device_type });
      if (labelDiff) labelChanged.push({ id: nodeId, label: d.name || `device-${d.id}` });
    }
    if (typeChanged.length > 0 || labelChanged.length > 0) {
      const unionIds = [...new Set([...typeChanged.map((c) => c.id), ...labelChanged.map((c) => c.id)])];
      for (const chunk of chunkArr(unionIds, 500)) {
        const typeSet = typeChanged.filter((c) => chunk.includes(c.id));
        const labelSet = labelChanged.filter((c) => chunk.includes(c.id));
        const sets: string[] = [];
        const params: unknown[] = [];
        if (typeSet.length > 0) {
          sets.push(`node_type = CASE id ${typeSet.map(() => 'WHEN ? THEN ?').join(' ')} ELSE node_type END`);
          params.push(...typeSet.flatMap((c) => [c.id, c.nodeType]));
        }
        if (labelSet.length > 0) {
          sets.push(`label = CASE id ${labelSet.map(() => 'WHEN ? THEN ?').join(' ')} ELSE label END`);
          params.push(...labelSet.flatMap((c) => [c.id, c.label]));
        }
        sets.push('updated_at = ?');
        params.push(now, ...chunk);
        await tx.execute(
          `UPDATE topology_nodes SET ${sets.join(', ')} WHERE id IN (${chunk.map(() => '?').join(',')})`,
          params,
        );
      }
    }
    return created;
  });
}
