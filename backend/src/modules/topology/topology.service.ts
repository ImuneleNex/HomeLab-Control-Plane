import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { chunkArr } from '../../utils/arrays.js';
import type { EventsService } from '../events/events.service.js';
import type { LinkCandidate, SnmpOptions } from '../../discovery/links.js';
import {
  EDGE_COLUMNS,
  NODE_COLUMNS,
  EdgeConflictError,
  type DeviceSummary,
  type NodeConnection,
  type NodeDetail,
  type TopologyEdge,
  type TopologyGroup,
  type TopologyHistoryEntry,
  type TopologyInterface,
  type TopologyNode,
  type TopologySnapshot,
} from './topology.types.js';
import {
  deriveSubnet,
  detectSubnets,
  mapDeviceSummary,
  mapEdge,
  mapNode,
  num,
} from './topology.mappers.js';
import { listHistory, recordHistoryBatch } from './topology.history.js';
import {
  createInterface as insertInterface,
  deleteInterface as deleteInterfaceRow,
  getInterface as selectInterface,
  listInterfaces as selectInterfaces,
  updateInterface as updateInterfaceRow,
  type CreateInterfaceInput,
  type UpdateInterfaceInput,
} from './topology.interfaces.js';
import {
  assignNodeToGroup as assignNode,
  createGroup as insertGroup,
  deleteGroup as deleteGroupRow,
  listGroups as selectGroups,
  unassignNodeFromGroup as unassignNode,
  updateGroup as updateGroupRow,
  type CreateGroupInput,
  type UpdateGroupInput,
} from './topology.groups.js';
import { importTopologyBundle, type TopologyImportInput } from './topology.import.js';
import { syncNodesFromDevices } from './topology.sync.js';
import { runLinkDiscovery } from './topology.linkdiscovery.js';

// Public facade re-exports: consumers (routes, other services) keep importing
// types and errors from this module even though they live in topology.types.ts.
export { EdgeConflictError };
export { deriveSubnet } from './topology.mappers.js';
export type {
  DeviceSummary,
  NodeConnection,
  NodeDetail,
  SubnetInfo,
  TopologyEdge,
  TopologyGroup,
  TopologyHistoryEntry,
  TopologyInterface,
  TopologyNode,
  TopologySnapshot,
} from './topology.types.js';

/**
 * Topology service: nodes, edges, layout, snapshot, detail and the public
 * API surface used by the routes.
 *
 * The heavy, cohesive pieces live in focused modules next to this file:
 *  - topology.types.ts        — domain types + errors
 *  - topology.mappers.ts      — row → domain mappers, subnet helpers
 *  - topology.history.ts      — node change history
 *  - topology.interfaces.ts   — interface CRUD
 *  - topology.groups.ts       — group CRUD + assignments
 *  - topology.import.ts       — JSON bundle import
 *  - topology.sync.ts         — device → node reconciliation
 *  - topology.linkdiscovery.ts — SNMP LLDP/FDB link discovery
 *
 * Event emission stays here so routes see one service with one behaviour.
 */
export class TopologyService {
  constructor(
    private db: Db,
    private events: EventsService,
  ) {}

  /** Full topology snapshot (nodes + edges + groups + subnets). */
  async getSnapshot(): Promise<TopologySnapshot> {
    const [nodeRows, edgeRows, devices, groups] = await Promise.all([
      this.db.query<Record<string, unknown>>(`SELECT ${NODE_COLUMNS} FROM topology_nodes ORDER BY id`),
      this.db.query<Record<string, unknown>>(`SELECT ${EDGE_COLUMNS} FROM topology_edges ORDER BY id`),
      this.db.query<Record<string, unknown>>(
        `SELECT id, name, ip, mac, hostname, vendor, model, os, device_type, status,
                type_source, type_confidence, subnet
         FROM devices`,
      ),
      this.listGroups(),
    ]);
    const byDevice = new Map<number, DeviceSummary>();
    for (const d of devices) byDevice.set(Number(d.id), mapDeviceSummary(d));
    const nodes = nodeRows
      .filter((r) => Number(r.hidden ?? 0) !== 1)
      .map((r) => {
        const n = mapNode(r);
        if (n.deviceId !== null) {
          const dev = byDevice.get(n.deviceId);
          // Fallback: legacy devices have an empty `subnet` column — derive a
          // /24 prefix on the fly so the subnet filter never empties the map.
          if (dev && dev.subnet === '') dev.subnet = deriveSubnet(dev.ip);
          n.device = dev ?? null;
        }
        return n;
      });
    const subnets = detectSubnets(devices.map((d) => String(d.ip ?? '')));
    return {
      nodes,
      edges: edgeRows.map(mapEdge),
      groups,
      subnets,
      updatedAt: nowIso(),
    };
  }

  /** Ensure every device has a topology node; drop orphaned nodes and edges. */
  async syncFromDevices(): Promise<number[]> {
    return syncNodesFromDevices(this.db);
  }

  // ---------- nodes ----------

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
    const node = (await this.getNode(Number(rows[0]?.id)))!;
    await this.events.emit({
      type: 'topology.node.added',
      severity: 'info',
      sourceType: 'topology',
      sourceId: node.id,
      message: `Добавлен узел «${node.label}»`,
      data: { nodeId: node.id, label: node.label },
    });
    return node;
  }

  async updateNode(
    id: number,
    patch: {
      label?: string;
      nodeType?: string;
      x?: number;
      y?: number;
      color?: string;
    },
  ): Promise<TopologyNode | undefined> {
    const current = await this.getNode(id);
    if (!current) return undefined;
    const sets: string[] = [];
    const params: unknown[] = [];
    const changes: Array<{ field: string; oldValue: string; newValue: string }> = [];
    if (patch.label !== undefined && patch.label !== current.label) {
      sets.push('label = ?'); params.push(patch.label);
      sets.push('label_source = ?'); params.push('manual');
      changes.push({ field: 'label', oldValue: current.label, newValue: patch.label });
    }
    if (patch.nodeType !== undefined && patch.nodeType !== current.nodeType) {
      sets.push('node_type = ?'); params.push(patch.nodeType);
      sets.push('type_source = ?'); params.push('manual');
      changes.push({ field: 'node_type', oldValue: current.nodeType, newValue: patch.nodeType });
    }
    if (patch.x !== undefined && patch.x !== current.x) {
      sets.push('x = ?'); params.push(patch.x);
      changes.push({ field: 'x', oldValue: String(current.x), newValue: String(patch.x) });
    }
    if (patch.y !== undefined && patch.y !== current.y) {
      sets.push('y = ?'); params.push(patch.y);
      changes.push({ field: 'y', oldValue: String(current.y), newValue: String(patch.y) });
    }
    if (patch.color !== undefined && patch.color !== current.color) {
      sets.push('color = ?'); params.push(patch.color);
      changes.push({ field: 'color', oldValue: String(current.color), newValue: String(patch.color) });
    }
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(nowIso());
      params.push(id);
      await this.db.transaction(async (tx) => {
        await tx.execute(`UPDATE topology_nodes SET ${sets.join(', ')} WHERE id = ?`, params);
        // Manual type override on a device-backed node propagates to the device,
        // so the Devices tab and the next syncFromDevices stay consistent.
        // type_source='manual' + confidence 1 protect it from re-classification
        // and discovery overwrites (P2-4 provenance).
        if (patch.nodeType !== undefined && patch.nodeType !== current.nodeType && current.deviceId !== null) {
          await tx.execute(
            `UPDATE devices SET device_type = ?, type_source = 'manual', type_confidence = 1, updated_at = ? WHERE id = ?`,
            [patch.nodeType, nowIso(), current.deviceId],
          );
        }
      });
      await recordHistoryBatch(this.db, id, changes);
    }
    const updated = await this.getNode(id);
    if (updated && changes.length > 0) {
      await this.events.emit({
        type: 'topology.node.updated',
        severity: 'info',
        sourceType: 'topology',
        sourceId: id,
        message: `Узел «${updated.label}» обновлён`,
        data: { nodeId: id, fields: changes.map((c) => c.field) },
      });
    }
    return updated;
  }

  /**
   * Remove a node. Device-backed nodes are hidden (they are re-created by
   * syncFromDevices otherwise); purely manual nodes are deleted for real.
   * Returns `{ deleted, hidden }` so the route/UI can react accordingly.
   */
  async deleteNode(id: number): Promise<{ deleted: boolean; hidden: boolean }> {
    const node = await this.getNode(id);
    if (!node) return { deleted: false, hidden: false };
    if (node.deviceId !== null) {
      await this.db.execute('UPDATE topology_nodes SET hidden = 1, updated_at = ? WHERE id = ?', [nowIso(), id]);
      await this.events.emit({
        type: 'topology.node.hidden',
        severity: 'info',
        sourceType: 'topology',
        sourceId: id,
        message: `Узел «${node.label}» скрыт (создан из устройства)`,
      });
      return { deleted: false, hidden: true };
    }
    await this.db.transaction(async (tx) => {
      await tx.execute('DELETE FROM topology_edges WHERE source_node_id = ? OR target_node_id = ?', [id, id]);
      await tx.execute('DELETE FROM topology_interfaces WHERE node_id = ?', [id]);
      await tx.execute('DELETE FROM topology_node_groups WHERE node_id = ?', [id]);
      await tx.execute('DELETE FROM topology_history WHERE node_id = ?', [id]);
      await tx.execute('DELETE FROM topology_nodes WHERE id = ?', [id]);
    });
    await this.events.emit({
      type: 'topology.node.removed',
      severity: 'info',
      sourceType: 'topology',
      sourceId: id,
      message: `Удалён узел #${id}`,
    });
    return { deleted: true, hidden: false };
  }

  /** Bring a hidden device-backed node back. */
  async unhideNode(id: number): Promise<boolean> {
    const result = await this.db.execute('UPDATE topology_nodes SET hidden = 0, updated_at = ? WHERE id = ?', [
      nowIso(),
      id,
    ]);
    if (result.changes > 0) {
      await this.events.emit({
        type: 'topology.node.visible',
        severity: 'info',
        sourceType: 'topology',
        sourceId: id,
        message: `Узел #${id} снова видим`,
      });
    }
    return result.changes > 0;
  }

  /** List hidden (device-backed) nodes so the UI can offer unhiding. */
  async listHiddenNodes(): Promise<TopologyNode[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT ${NODE_COLUMNS} FROM topology_nodes WHERE hidden = 1 ORDER BY id`,
    );
    return rows.map(mapNode);
  }

  // ---------- edges ----------

  async createEdge(input: {
    sourceNodeId: number;
    targetNodeId: number;
    label?: string;
    sourceInterface?: string;
    targetInterface?: string;
    speedMbps?: number | null;
    linkType?: string;
    confidence?: number;
  }): Promise<TopologyEdge> {
    // Reject duplicates up front (P2-5). The unique pair index added in
    // migration 003 guards against races, but a friendly 409 is better than
    // a constraint violation.
    const existing = await this.findEdgeBetween(input.sourceNodeId, input.targetNodeId);
    if (existing) throw new EdgeConflictError(existing);
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO topology_edges
         (source_node_id, target_node_id, label, kind, source_interface, target_interface,
          speed_mbps, link_type, confidence, created_at, updated_at)
       VALUES (?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        input.sourceNodeId,
        input.targetNodeId,
        input.label ?? '',
        input.sourceInterface ?? '',
        input.targetInterface ?? '',
        input.speedMbps ?? null,
        input.linkType ?? 'physical',
        input.confidence ?? 1,
        now,
        now,
      ],
    );
    const id = Number(rows[0]?.id);
    const edge = await this.getEdge(id);
    await this.events.emit({
      type: 'topology.edge.added',
      severity: 'info',
      sourceType: 'topology',
      sourceId: id,
      message: 'Добавлена связь',
      data: { edgeId: id, sourceNodeId: input.sourceNodeId, targetNodeId: input.targetNodeId },
    });
    return edge!;
  }

  async updateEdge(
    id: number,
    patch: {
      label?: string;
      sourceInterface?: string;
      targetInterface?: string;
      speedMbps?: number | null;
      linkType?: string;
      confidence?: number;
    },
  ): Promise<TopologyEdge | undefined> {
    const current = await this.getEdge(id);
    if (!current) return undefined;
    const sets: string[] = [];
    const params: unknown[] = [];
    const changes: Array<{ field: string; oldValue: string; newValue: string }> = [];
    const apply = <K extends keyof TopologyEdge>(
      key: K,
      col: string,
      value: TopologyEdge[K] | undefined,
    ): void => {
      if (value === undefined || value === current[key]) return;
      sets.push(`${col} = ?`);
      params.push(value);
      changes.push({ field: key, oldValue: String(current[key] ?? ''), newValue: String(value) });
    };
    apply('label', 'label', patch.label);
    apply('sourceInterface', 'source_interface', patch.sourceInterface);
    apply('targetInterface', 'target_interface', patch.targetInterface);
    apply('speedMbps', 'speed_mbps', patch.speedMbps);
    apply('linkType', 'link_type', patch.linkType);
    apply('confidence', 'confidence', patch.confidence);
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(nowIso());
      params.push(id);
      await this.db.execute(`UPDATE topology_edges SET ${sets.join(', ')} WHERE id = ?`, params);
      const srcNode = await this.nodeIdForEdge(id, 'source');
      if (srcNode !== null) {
        await recordHistoryBatch(
          this.db,
          srcNode,
          changes.map((c) => ({ field: `edge.${c.field}`, oldValue: c.oldValue, newValue: c.newValue })),
        );
      }
    }
    return this.getEdge(id);
  }

  async deleteEdge(id: number): Promise<boolean> {
    const result = await this.db.execute('DELETE FROM topology_edges WHERE id = ?', [id]);
    if (result.changes > 0) {
      await this.events.emit({
        type: 'topology.edge.removed',
        severity: 'info',
        sourceType: 'topology',
        sourceId: id,
        message: 'Удалена связь',
      });
    }
    return result.changes > 0;
  }

  /** Replace node positions in bulk (drag-and-drop layout save). */
  async saveLayout(positions: Array<{ id: number; x: number; y: number }>): Promise<void> {
    if (positions.length === 0) return;
    const now = nowIso();
    // P3.1: one batched UPDATE per chunk (CASE per id) instead of one UPDATE
    // per node. The route caps positions at 500, so a single statement stays
    // far below the driver parameter limits.
    for (const chunk of chunkArr(positions, 500)) {
      const when = chunk.map(() => 'WHEN ? THEN ?').join(' ');
      const ids = chunk.map((p) => p.id);
      const params: unknown[] = [
        ...chunk.flatMap((p) => [p.id, p.x]),
        ...chunk.flatMap((p) => [p.id, p.y]),
        now,
        ...ids,
      ];
      await this.db.execute(
        `UPDATE topology_nodes SET
           x = CASE id ${when} ELSE x END,
           y = CASE id ${when} ELSE y END,
           updated_at = ?
         WHERE id IN (${ids.map(() => '?').join(',')})`,
        params,
      );
    }
    await this.events.emit({
      type: 'topology.layout.saved',
      severity: 'info',
      sourceType: 'topology',
      sourceId: 'layout',
      message: 'Позиции узлов сохранены',
      data: { nodes: positions.length },
    });
  }

  // ---------- interfaces ----------

  async listInterfaces(nodeId?: number): Promise<TopologyInterface[]> {
    return selectInterfaces(this.db, nodeId);
  }

  async createInterface(input: CreateInterfaceInput): Promise<TopologyInterface> {
    return insertInterface(this.db, input);
  }

  async updateInterface(id: number, patch: UpdateInterfaceInput): Promise<TopologyInterface | undefined> {
    return updateInterfaceRow(this.db, id, patch);
  }

  async deleteInterface(id: number): Promise<boolean> {
    return deleteInterfaceRow(this.db, id);
  }

  // ---------- groups ----------

  async listGroups(): Promise<TopologyGroup[]> {
    return selectGroups(this.db);
  }

  async createGroup(input: CreateGroupInput): Promise<TopologyGroup> {
    const group = await insertGroup(this.db, input);
    await this.events.emit({
      type: 'topology.group.added',
      severity: 'info',
      sourceType: 'topology',
      sourceId: group.id,
      message: `Создана группа «${input.name}»`,
    });
    return group;
  }

  async updateGroup(id: number, patch: UpdateGroupInput): Promise<TopologyGroup | undefined> {
    return updateGroupRow(this.db, id, patch);
  }

  async deleteGroup(id: number): Promise<boolean> {
    const removed = await deleteGroupRow(this.db, id);
    if (removed) {
      await this.events.emit({
        type: 'topology.group.removed',
        severity: 'info',
        sourceType: 'topology',
        sourceId: id,
        message: 'Удалена группа',
      });
    }
    return removed;
  }

  async assignNodeToGroup(nodeId: number, groupId: number): Promise<void> {
    await assignNode(this.db, nodeId, groupId);
  }

  async unassignNodeFromGroup(nodeId: number, groupId: number): Promise<void> {
    await unassignNode(this.db, nodeId, groupId);
  }

  // ---------- import ----------

  async importTopology(input: TopologyImportInput): Promise<{ nodes: number; edges: number; groups: number }> {
    return importTopologyBundle(this.db, input);
  }

  // ---------- detail ----------

  async getNodeDetail(id: number): Promise<NodeDetail | undefined> {
    const node = await this.getNode(id);
    if (!node) return undefined;
    const [interfaces, history, connections] = await Promise.all([
      this.listInterfaces(id),
      this.getHistory(id),
      this.getConnections(id),
    ]);
    const metrics = node.deviceId !== null ? await this.readDeviceMetrics(node.deviceId) : null;
    return { node, interfaces, connections, history, metrics };
  }

  async getConnections(id: number): Promise<NodeConnection[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT e.id, e.source_node_id, e.target_node_id, e.label, e.kind,
              e.source_interface, e.target_interface, e.speed_mbps,
              e.link_type, e.confidence, e.created_at, e.updated_at
       FROM topology_edges e
       WHERE e.source_node_id = ? OR e.target_node_id = ? ORDER BY e.id`,
      [id, id],
    );
    const peerIds = new Set<number>();
    for (const r of rows) {
      const s = Number(r.source_node_id);
      const t = Number(r.target_node_id);
      if (s !== id) peerIds.add(s);
      if (t !== id) peerIds.add(t);
    }
    const peers = await this.getNodesByIds([...peerIds]);
    const result: NodeConnection[] = [];
    for (const r of rows) {
      const s = Number(r.source_node_id);
      const t = Number(r.target_node_id);
      const peerId = s === id ? t : s;
      result.push({
        edge: mapEdge(r),
        peer: peers.get(peerId) ?? { id: peerId, label: `node-${peerId}`, nodeType: 'device' },
      });
    }
    return result;
  }

  /** Latest monitoring summary for a device (canonical metric names). */
  async readDeviceMetrics(deviceId: number): Promise<NodeDetail['metrics']> {
    // metrics.host_id references managed_hosts.id, not devices.id — resolve the
    // managed host by the device's IP address (P1-1). Missing host → null.
    const device = await this.db.queryOne<{ ip: string }>('SELECT ip FROM devices WHERE id = ?', [deviceId]);
    if (!device || !device.ip) return null;
    const rows = await this.db.query<{ name: string; value: number; unit: string }>(
      `SELECT m.name, m.value, m.unit
       FROM metrics m
       JOIN managed_hosts h ON h.id = m.host_id
       WHERE h.address = ? AND m.name IN (?, ?, ?, ?, ?, ?, ?, ?)
       AND m.collected_at = (
         SELECT MAX(m2.collected_at) FROM metrics m2
         JOIN managed_hosts h2 ON h2.id = m2.host_id
         WHERE h2.address = ?
       )
       LIMIT 16`,
      [
        device.ip,
        'cpu.usage_percent', 'mem.usage_percent', 'mem.used_bytes', 'mem.total_bytes',
        'net.rx_bytes_per_sec', 'net.tx_bytes_per_sec', 'uptime.seconds', 'temp.celsius',
        device.ip,
      ],
    );
    if (rows.length === 0) return null;
    const m = new Map(rows.map((r) => [r.name, r.value]));
    return {
      cpu: num(m.get('cpu.usage_percent')),
      memUsagePercent: num(m.get('mem.usage_percent')),
      memUsedBytes: num(m.get('mem.used_bytes')),
      memTotalBytes: num(m.get('mem.total_bytes')),
      netRxBytesPerSec: num(m.get('net.rx_bytes_per_sec')),
      netTxBytesPerSec: num(m.get('net.tx_bytes_per_sec')),
      uptimeSeconds: num(m.get('uptime.seconds')),
      tempCelsius: num(m.get('temp.celsius')),
    };
  }

  // ---------- history ----------

  async getHistory(nodeId: number, limit = 100): Promise<TopologyHistoryEntry[]> {
    return listHistory(this.db, nodeId, limit);
  }

  // ---------- link discovery ----------

  /**
   * Discover physical links from SNMP-capable devices (LLDP + Bridge MIB).
   * Returns the number of edges created/updated. Requires `snmp` options.
   */
  async discoverLinks(snmp: SnmpOptions): Promise<{ created: number; candidates: LinkCandidate[] }> {
    return runLinkDiscovery(this.db, this.events, () => this.syncFromDevices(), snmp);
  }

  // ---------- internals ----------

  async getNode(id: number): Promise<TopologyNode | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT ${NODE_COLUMNS} FROM topology_nodes WHERE id = ?`,
      [id],
    );
    if (!row) return undefined;
    const node = mapNode(row);
    if (node.deviceId !== null) {
      const dev = await this.db.queryOne<Record<string, unknown>>(
        `SELECT id, name, ip, mac, hostname, vendor, model, os, device_type, status,
                type_source, type_confidence, subnet
         FROM devices WHERE id = ?`,
        [node.deviceId],
      );
      node.device = dev ? mapDeviceSummary(dev) : null;
    }
    return node;
  }

  async getNodesByIds(ids: number[]): Promise<Map<number, TopologyNode>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT ${NODE_COLUMNS} FROM topology_nodes WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    return new Map(rows.map((r) => [Number(r.id), mapNode(r)]));
  }

  async getEdge(id: number): Promise<TopologyEdge | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT ${EDGE_COLUMNS} FROM topology_edges WHERE id = ?`,
      [id],
    );
    return row ? mapEdge(row) : undefined;
  }

  /** Find an edge between two nodes in either direction (or undefined). */
  async findEdgeBetween(a: number, b: number): Promise<TopologyEdge | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT ${EDGE_COLUMNS} FROM topology_edges
       WHERE (source_node_id = ? AND target_node_id = ?) OR (source_node_id = ? AND target_node_id = ?)
       LIMIT 1`,
      [a, b, b, a],
    );
    return row ? mapEdge(row) : undefined;
  }

  async getInterface(id: number): Promise<TopologyInterface | undefined> {
    return selectInterface(this.db, id);
  }

  private async nodeIdForEdge(edgeId: number, side: 'source' | 'target'): Promise<number | null> {
    const row = await this.db.queryOne<{ node_id: number | null }>(
      `SELECT ${side === 'source' ? 'source_node_id' : 'target_node_id'} AS node_id FROM topology_edges WHERE id = ?`,
      [edgeId],
    );
    return row?.node_id === null || row?.node_id === undefined ? null : Number(row.node_id);
  }
}
