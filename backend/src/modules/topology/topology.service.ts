import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { chunkArr } from '../../utils/arrays.js';
import type { EventsService } from '../events/events.service.js';
import type { DeviceType, DeviceStatus } from '../../discovery/types.js';
import {
  discoverLldpNeighbors,
  discoverBridgeFdb,
  matchLldpLinks,
  matchMacLinks,
  readInterfaces,
  type LinkCandidate,
  type LldpNeighbor,
  type BridgeFdbEntry,
  type DiscoveredInterface,
  type SnmpOptions,
} from '../../discovery/links.js';
import { logger } from '../../logger.js';

export interface DeviceSummary {
  id: number;
  name: string;
  ip: string;
  mac: string;
  hostname: string;
  vendor: string;
  model: string;
  os: string;
  deviceType: DeviceType;
  status: DeviceStatus;
  typeSource: string;
  typeConfidence: number;
  subnet: string;
}

export interface TopologyNode {
  id: number;
  deviceId: number | null;
  label: string;
  nodeType: string;
  x: number;
  y: number;
  color: string;
  hidden: boolean;
  createdAt: string;
  updatedAt: string;
  device?: DeviceSummary | null;
}

export interface TopologyEdge {
  id: number;
  sourceNodeId: number;
  targetNodeId: number;
  label: string;
  kind: string;
  sourceInterface: string;
  targetInterface: string;
  speedMbps: number | null;
  linkType: string;
  confidence: number;
  createdAt: string;
  updatedAt: string;
}

export interface TopologyInterface {
  id: number;
  nodeId: number;
  name: string;
  mac: string;
  ip: string;
  speedMbps: number | null;
  status: string;
  vlanId: number | null;
  ifType: string;
  createdAt: string;
  updatedAt: string;
}

export interface TopologyGroup {
  id: number;
  name: string;
  description: string;
  color: string;
  createdAt: string;
  updatedAt: string;
  nodeIds: number[];
}

export interface TopologyHistoryEntry {
  id: number;
  nodeId: number;
  field: string;
  oldValue: string;
  newValue: string;
  changedAt: string;
}

export interface NodeConnection {
  edge: TopologyEdge;
  peer: {
    id: number;
    label: string;
    nodeType: string;
    device?: DeviceSummary | null;
  };
}

export interface NodeDetail {
  node: TopologyNode;
  interfaces: TopologyInterface[];
  connections: NodeConnection[];
  history: TopologyHistoryEntry[];
  metrics: {
    cpu: number | null;
    memUsagePercent: number | null;
    memUsedBytes: number | null;
    memTotalBytes: number | null;
    netRxBytesPerSec: number | null;
    netTxBytesPerSec: number | null;
    uptimeSeconds: number | null;
    tempCelsius: number | null;
  } | null;
}

export interface SubnetInfo {
  subnet: string;
  deviceCount: number;
}

export interface TopologySnapshot {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  groups: TopologyGroup[];
  subnets: SubnetInfo[];
  updatedAt: string;
}

/** Raised by createEdge when the same node pair is already connected. */
export class EdgeConflictError extends Error {
  readonly code = 'edge_exists';
  readonly statusCode = 409;
  constructor(readonly existing: TopologyEdge) {
    super('Связь между этими узлами уже существует');
    this.name = 'EdgeConflictError';
  }
}

const NODE_COLUMNS =
  'id, device_id, label, node_type, x, y, color, hidden, created_at, updated_at';
const EDGE_COLUMNS =
  'id, source_node_id, target_node_id, label, kind, source_interface, target_interface, speed_mbps, link_type, confidence, created_at, updated_at';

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
    return this.db.transaction(async (tx) => {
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
      changes.push({ field: 'color', oldValue: current.color, newValue: patch.color });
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
      await this.recordHistoryBatch(id, changes);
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
        await this.recordHistoryBatch(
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
    const rows = await this.db.query<Record<string, unknown>>(
      nodeId
        ? 'SELECT id, node_id, name, mac, ip, speed_mbps, status, vlan_id, if_type, created_at, updated_at FROM topology_interfaces WHERE node_id = ? ORDER BY id'
        : 'SELECT id, node_id, name, mac, ip, speed_mbps, status, vlan_id, if_type, created_at, updated_at FROM topology_interfaces ORDER BY node_id, id',
      nodeId ? [nodeId] : [],
    );
    return rows.map(mapInterface);
  }

  async createInterface(input: {
    nodeId: number;
    name: string;
    mac?: string;
    ip?: string;
    speedMbps?: number | null;
    status?: string;
    vlanId?: number | null;
    ifType?: string;
  }): Promise<TopologyInterface> {
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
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
    await this.recordHistory(input.nodeId, 'interface.added', '', input.name);
    return (await this.getInterface(id))!;
  }

  async updateInterface(
    id: number,
    patch: {
      name?: string;
      mac?: string;
      ip?: string;
      speedMbps?: number | null;
      status?: string;
      vlanId?: number | null;
      ifType?: string;
    },
  ): Promise<TopologyInterface | undefined> {
    const current = await this.getInterface(id);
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
      await this.db.execute(`UPDATE topology_interfaces SET ${sets.join(', ')} WHERE id = ?`, params);
      await this.recordHistoryBatch(current.nodeId, changes);
    }
    return this.getInterface(id);
  }

  async deleteInterface(id: number): Promise<boolean> {
    const iface = await this.getInterface(id);
    const result = await this.db.execute('DELETE FROM topology_interfaces WHERE id = ?', [id]);
    if (iface && result.changes > 0) {
      await this.recordHistory(iface.nodeId, 'interface.removed', iface.name, '');
    }
    return result.changes > 0;
  }

  // ---------- groups ----------

  async listGroups(): Promise<TopologyGroup[]> {
    const [groups, assignments] = await Promise.all([
      this.db.query<Record<string, unknown>>(
        'SELECT id, name, description, color, created_at, updated_at FROM topology_groups ORDER BY name',
      ),
      this.db.query<Record<string, unknown>>('SELECT node_id, group_id FROM topology_node_groups'),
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

  // ---------- import ----------

  /**
   * Import a topology bundle (as produced by the frontend JSON export).
   * Runs in one transaction: full graph validation happens before any insert,
   * so a malformed file never leaves partial rows behind (P1-4, P3-3).
   *
   * `deviceId` from the export is ignored — devices are never imported;
   * imported nodes are always manual (`device_id = NULL`).
   */
  async importTopology(input: {
    nodes: Array<{ id: number; label: string; nodeType?: string; x?: number; y?: number; color?: string }>;
    edges: Array<{ sourceNodeId: number; targetNodeId: number; label?: string; linkType?: string; speedMbps?: number | null; confidence?: number }>;
    groups: Array<{ name: string; description?: string; color?: string; nodeIds?: number[] }>;
  }): Promise<{ nodes: number; edges: number; groups: number }> {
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

    return this.db.transaction(async (tx) => {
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

  async createGroup(input: { name: string; description?: string; color?: string }): Promise<TopologyGroup> {
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO topology_groups (name, description, color, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
      [input.name, input.description ?? '', input.color ?? '', now, now],
    );
    const id = Number(rows[0]?.id);
    await this.events.emit({
      type: 'topology.group.added',
      severity: 'info',
      sourceType: 'topology',
      sourceId: id,
      message: `Создана группа «${input.name}»`,
    });
    const groups = await this.listGroups();
    return groups.find((g) => g.id === id)!;
  }

  async updateGroup(
    id: number,
    patch: { name?: string; description?: string; color?: string },
  ): Promise<TopologyGroup | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.name !== undefined) { sets.push('name = ?'); params.push(patch.name); }
    if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description); }
    if (patch.color !== undefined) { sets.push('color = ?'); params.push(patch.color); }
    if (sets.length === 0) {
      const groups = await this.listGroups();
      return groups.find((g) => g.id === id);
    }
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);
    await this.db.execute(`UPDATE topology_groups SET ${sets.join(', ')} WHERE id = ?`, params);
    const groups = await this.listGroups();
    return groups.find((g) => g.id === id);
  }

  async deleteGroup(id: number): Promise<boolean> {
    const result = await this.db.execute('DELETE FROM topology_groups WHERE id = ?', [id]);
    if (result.changes > 0) {
      await this.events.emit({
        type: 'topology.group.removed',
        severity: 'info',
        sourceType: 'topology',
        sourceId: id,
        message: 'Удалена группа',
      });
    }
    return result.changes > 0;
  }

  async assignNodeToGroup(nodeId: number, groupId: number): Promise<void> {
    // Portable idempotent upsert: ON CONFLICT … DO NOTHING (Postgres) vs
    // INSERT OR IGNORE (SQLite). The PRIMARY KEY (node_id, group_id) from
    // migration 002 backs the conflict target on both engines.
    const sql =
      this.db.dialect === 'postgres'
        ? 'INSERT INTO topology_node_groups (node_id, group_id) VALUES (?, ?) ON CONFLICT (node_id, group_id) DO NOTHING'
        : 'INSERT OR IGNORE INTO topology_node_groups (node_id, group_id) VALUES (?, ?)';
    await this.db.execute(sql, [nodeId, groupId]);
    await this.recordHistory(nodeId, 'group.assigned', '', String(groupId));
  }

  async unassignNodeFromGroup(nodeId: number, groupId: number): Promise<void> {
    await this.db.execute('DELETE FROM topology_node_groups WHERE node_id = ? AND group_id = ?', [nodeId, groupId]);
    await this.recordHistory(nodeId, 'group.unassigned', String(groupId), '');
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
    const rows = await this.db.query<Record<string, unknown>>(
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

  // ---------- link discovery ----------

  /**
   * Discover physical links from SNMP-capable devices (LLDP + Bridge MIB).
   * Returns the number of edges created/updated. Requires `snmp` options.
   */
  async discoverLinks(snmp: SnmpOptions): Promise<{ created: number; candidates: LinkCandidate[] }> {
    // Make sure every device has a topology node first, otherwise the
    // candidate→edge step has nothing to attach to.
    await this.syncFromDevices();
    const devices = await this.db.query<{
      id: number; ip: string; mac: string; hostname: string; name: string;
    }>('SELECT id, ip, mac, hostname, name FROM devices WHERE ip != ? AND ip != ?', ['', '0.0.0.0']);
    const inventory = devices.map((d) => ({
      ip: d.ip,
      mac: d.mac,
      hostname: d.hostname,
      name: d.name,
    }));
    const ips = devices.map((d) => d.ip);

    // LLDP neighbors, FDB and the interface table for every candidate host
    // (bounded concurrency). Interfaces are read in the same pass so they can
    // be persisted to topology_interfaces and enrich edge speeds (P2-6).
    const neighborsByIp = new Map<string, LldpNeighbor[]>();
    const fdbByIp = new Map<string, BridgeFdbEntry[]>();
    const interfacesByIp = new Map<string, DiscoveredInterface[]>();
    const CONCURRENCY = 8;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, ips.length || 1) }, async () => {
      while (cursor < ips.length) {
        const ip = ips[cursor++]!;
        const [lldp, fdb, ifaces] = await Promise.allSettled([
          discoverLldpNeighbors(ip, snmp),
          discoverBridgeFdb(ip, snmp),
          readInterfaces(ip, snmp),
        ]);
        if (lldp.status === 'fulfilled' && lldp.value.length > 0) neighborsByIp.set(ip, lldp.value);
        if (fdb.status === 'fulfilled' && fdb.value.length > 0) fdbByIp.set(ip, fdb.value);
        if (ifaces.status === 'fulfilled' && ifaces.value.length > 0) interfacesByIp.set(ip, ifaces.value);
      }
    });
    await Promise.all(workers);

    const lldpCandidates = matchLldpLinks(neighborsByIp, inventory);
    const macCandidates = matchMacLinks(fdbByIp, inventory);
    const candidates = mergeCandidates([...lldpCandidates, ...macCandidates]);

    // Fill speedMbps from the source device's interface table (ifSpeed/
    // ifHighSpeed already normalized by readInterfaces).
    enrichCandidatesWithSpeeds(candidates, neighborsByIp, fdbByIp, interfacesByIp);

    // Persist discovered interfaces (idempotent per node_id + name).
    await this.upsertDiscoveredInterfaces(interfacesByIp);

    const created = await this.upsertDiscoveredEdges(candidates);
    if (candidates.length > 0) {
      await this.events.emit({
        type: 'topology.link.discovered',
        severity: 'info',
        sourceType: 'topology',
        sourceId: 'discovery',
        message: `Автоматическое обнаружение связей: найдено ${candidates.length}`,
        data: { lldp: lldpCandidates.length, mac: macCandidates.length, total: candidates.length },
      });
    }
    logger.info({ lldp: lldpCandidates.length, mac: macCandidates.length }, 'link discovery finished');
    return { created, candidates };
  }

  /** Upsert discovered link candidates as edges (idempotent by node pair). */
  private async upsertDiscoveredEdges(candidates: LinkCandidate[]): Promise<number> {
    // P0-3: map by device IP (via the devices table), never by Number(ip).
    // NOTE: the alias is `node_id` (lowercase) — PostgreSQL folds unquoted
    // identifiers, so a camelCase alias would come back as lowercase and the
    // map would silently fill with NaN, dropping every candidate on Postgres.
    const rows = await this.db.query<{ node_id: number; ip: string }>(
      `SELECT tn.id AS node_id, d.ip AS ip
       FROM topology_nodes tn
       JOIN devices d ON d.id = tn.device_id
       WHERE tn.device_id IS NOT NULL AND d.ip != ''`,
    );
    const byIp = new Map<string, number>();
    for (const r of rows) if (r.ip) byIp.set(r.ip, Number(r.node_id));
    const now = nowIso();

    // Resolve candidates to concrete node pairs, dropping unknown/self links.
    // Duplicate pairs keep the LAST candidate's data (the old sequential loop
    // inserted once and then updated — net effect: last writer wins).
    const pairs = new Map<string, { src: number; tgt: number; c: LinkCandidate }>();
    for (const c of candidates) {
      const srcId = c.sourceIp ? byIp.get(c.sourceIp) : undefined;
      const tgtId = c.targetIp ? byIp.get(c.targetIp) : undefined;
      if (!srcId || !tgtId || srcId === tgtId) continue;
      pairs.set(edgeKey(srcId, tgtId), { src: srcId, tgt: tgtId, c });
    }
    if (pairs.size === 0) return 0;

    // P3.1: load every existing edge among the involved nodes with ONE query
    // (previously a SELECT per candidate).
    const involved = [...new Set([...pairs.values()].flatMap((p) => [p.src, p.tgt]))];
    const edgeIdByKey = new Map<string, number>();
    for (const ids of chunkArr(involved, 500)) {
      const edgeRows = await this.db.query<{ id: number; source_node_id: number; target_node_id: number }>(
        `SELECT id, source_node_id, target_node_id FROM topology_edges
         WHERE source_node_id IN (${ids.map(() => '?').join(',')}) OR target_node_id IN (${ids.map(() => '?').join(',')})`,
        [...ids, ...ids],
      );
      for (const r of edgeRows) {
        const k = edgeKey(Number(r.source_node_id), Number(r.target_node_id));
        if (!edgeIdByKey.has(k)) edgeIdByKey.set(k, Number(r.id));
      }
    }

    let created = 0;
    const toInsert: Array<{ src: number; tgt: number; c: LinkCandidate }> = [];
    for (const { src, tgt, c } of pairs.values()) {
      const edgeId = edgeIdByKey.get(edgeKey(src, tgt));
      if (edgeId !== undefined) {
        await this.db.execute(
          `UPDATE topology_edges SET
             kind = ?, source_interface = ?, target_interface = ?,
             speed_mbps = ?, confidence = ?, updated_at = ? WHERE id = ?`,
          [c.kind, c.sourceInterface, c.targetInterface, c.speedMbps ?? null, c.confidence, now, edgeId],
        );
        continue;
      }
      toInsert.push({ src, tgt, c });
    }
    // P3.1: one multi-row INSERT per chunk for the new edges.
    for (const chunk of chunkArr(toInsert, 200)) {
      const params: unknown[] = [];
      for (const p of chunk) {
        params.push(p.src, p.tgt, '', p.c.kind, p.c.sourceInterface, p.c.targetInterface, p.c.speedMbps ?? null, p.c.confidence, now, now);
      }
      await this.db.execute(
        `INSERT INTO topology_edges
           (source_node_id, target_node_id, label, kind, source_interface, target_interface,
            speed_mbps, link_type, confidence, created_at, updated_at)
         VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, 'physical', ?, ?, ?)").join(', ')}`,
        params,
      );
      created += chunk.length;
    }
    return created;
  }

  /**
   * Persist discovered interfaces per device node, idempotent on
   * (node_id, name) — the unique index from migration 003 backs the upsert.
   */
  private async upsertDiscoveredInterfaces(
    interfacesByIp: Map<string, DiscoveredInterface[]>,
  ): Promise<void> {
    const nodes = await this.db.query<{ id: number; device_id: number | null }>(
      'SELECT id, device_id FROM topology_nodes WHERE device_id IS NOT NULL',
    );
    const nodeByIp = new Map<string, number>();
    // Resolve node → device ip in one query instead of per node.
    const deviceRows = await this.db.query<{ id: number; ip: string }>(
      'SELECT id, ip FROM devices WHERE ip != ?',
      [''],
    );
    const ipByDevice = new Map(deviceRows.map((d) => [Number(d.id), d.ip]));
    for (const n of nodes) {
      const ip = n.device_id !== null ? ipByDevice.get(Number(n.device_id)) : undefined;
      if (ip) nodeByIp.set(ip, Number(n.id));
    }
    if (nodeByIp.size === 0) return;

    const now = nowIso();
    // P3.1: one multi-row upsert per chunk instead of one statement per
    // interface. The ON CONFLICT clause is dialect-specific (EXCLUDED vs
    // excluded); only the VALUES tuples change between statements.
    const cols = `(node_id, name, mac, ip, speed_mbps, status, vlan_id, if_type, created_at, updated_at)`;
    const tuple = `(?, ?, ?, '', ?, ?, NULL, ?, ?, ?)`;
    const onConflict =
      this.db.dialect === 'postgres'
        ? `ON CONFLICT (node_id, name) DO UPDATE SET
             mac = EXCLUDED.mac, speed_mbps = EXCLUDED.speed_mbps, status = EXCLUDED.status,
             if_type = EXCLUDED.if_type, updated_at = EXCLUDED.updated_at`
        : `ON CONFLICT (node_id, name) DO UPDATE SET
             mac = excluded.mac, speed_mbps = excluded.speed_mbps, status = excluded.status,
             if_type = excluded.if_type, updated_at = excluded.updated_at`;
    for (const [ip, ifaces] of interfacesByIp) {
      const nodeId = nodeByIp.get(ip);
      if (!nodeId) continue;
      const named = ifaces.filter((i) => i.name);
      for (const chunk of chunkArr(named, 200)) {
        const params: unknown[] = [];
        for (const i of chunk) {
          params.push(nodeId, i.name, i.mac ?? '', i.speedMbps ?? null, i.status, i.ifType ?? 'ethernet', now, now);
        }
        await this.db.execute(
          `INSERT INTO topology_interfaces ${cols} VALUES ${chunk.map(() => tuple).join(', ')} ${onConflict}`,
          params,
        );
      }
    }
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
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT id, node_id, name, mac, ip, speed_mbps, status, vlan_id, if_type, created_at, updated_at FROM topology_interfaces WHERE id = ?',
      [id],
    );
    return row ? mapInterface(row) : undefined;
  }

  private async nodeIdForEdge(edgeId: number, side: 'source' | 'target'): Promise<number | null> {
    const row = await this.db.queryOne<{ node_id: number | null }>(
      `SELECT ${side === 'source' ? 'source_node_id' : 'target_node_id'} AS node_id FROM topology_edges WHERE id = ?`,
      [edgeId],
    );
    return row?.node_id === null || row?.node_id === undefined ? null : Number(row.node_id);
  }

  private async recordHistory(nodeId: number, field: string, oldValue: string, newValue: string): Promise<void> {
    await this.db.execute(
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
  private async recordHistoryBatch(
    nodeId: number,
    records: Array<{ field: string; oldValue: string; newValue: string }>,
  ): Promise<void> {
    if (records.length === 0) return;
    const now = nowIso();
    for (const chunk of chunkArr(records, 200)) {
      const params: unknown[] = [];
      for (const r of chunk) params.push(nodeId, r.field, r.oldValue, r.newValue, now);
      await this.db.execute(
        `INSERT INTO topology_history (node_id, field, old_value, new_value, changed_at)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
        params,
      );
    }
  }
}

// ---------- helpers ----------

function mergeCandidates(candidates: LinkCandidate[]): LinkCandidate[] {
  const byKey = new Map<string, LinkCandidate>();
  for (const c of candidates) {
    const key = [c.sourceIp, c.targetIp].sort().join('|');
    const existing = byKey.get(key);
    if (!existing || c.confidence > existing.confidence) byKey.set(key, c);
  }
  return [...byKey.values()];
}

/**
 * Fill candidate.speedMbps from the local interface table (P2-6).
 * LLDP: match the local interface by lldpLocalPortId/Descr; FDB: match the
 * FDB port number against the interface table (port → ifName is ambiguous, so
 * prefer an exact ifIndex match when available, else the first interface whose
 * name contains the port name).
 */
function enrichCandidatesWithSpeeds(
  candidates: LinkCandidate[],
  neighborsByIp: Map<string, LldpNeighbor[]>,
  fdbByIp: Map<string, BridgeFdbEntry[]>,
  interfacesByIp: Map<string, DiscoveredInterface[]>,
): void {
  const speedByIface = (ip: string, iface: string): number | null => {
    if (!iface) return null;
    const ifaces = interfacesByIp.get(ip);
    if (!ifaces) return null;
    const exact = ifaces.find((i) => i.name === iface || `if${i.ifIndex}` === iface || String(i.ifIndex) === iface);
    if (exact) return exact.speedMbps;
    const partial = ifaces.find((i) => iface.toLowerCase().includes(i.name.toLowerCase()));
    return partial?.speedMbps ?? null;
  };

  for (const c of candidates) {
    if (c.speedMbps !== null) continue;
    if (c.kind === 'lldp') {
      // The display interface is the localPortDescr; the actual interface
      // name in IF-MIB usually matches localPortId — resolve it first.
      let iface = c.sourceInterface;
      const neighbors = neighborsByIp.get(c.sourceIp);
      if (neighbors) {
        const n = neighbors.find(
          (x) => x.localPortDescr === c.sourceInterface || x.localPortId === c.sourceInterface,
        );
        if (n && n.localPortId) iface = n.localPortId;
      }
      c.speedMbps = speedByIface(c.sourceIp, iface);
    } else {
      // FDB candidate: source interface is "port N" or an ifName — try it.
      c.speedMbps = speedByIface(c.sourceIp, c.sourceInterface);
    }
  }
}

/** Order-independent key for an undirected edge pair (P3.1 edge batching). */
function edgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** Derive a /24 subnet label from an IPv4 address (or '' if not parseable). */
export function deriveSubnet(ip: string): string {
  const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip);
  return m ? `${m[1]}.0/24` : '';
}

function detectSubnets(ips: string[]): SubnetInfo[] {
  const counts = new Map<string, number>();
  for (const ip of ips) {
    const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip);
    if (m) counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([prefix, count]) => ({ subnet: `${prefix}.0/24`, deviceCount: count }))
    .sort((a, b) => b.deviceCount - a.deviceCount);
}

function randomPos(): number {
  return Math.round(80 + Math.random() * 520);
}

function num(v: number | undefined): number | null {
  return v === undefined || Number.isNaN(v) ? null : v;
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
    hidden: Number(row.hidden ?? 0) === 1,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mapEdge(row: Record<string, unknown>): TopologyEdge {
  return {
    id: Number(row.id),
    sourceNodeId: Number(row.source_node_id),
    targetNodeId: Number(row.target_node_id),
    label: String(row.label ?? ''),
    kind: String(row.kind ?? 'manual'),
    sourceInterface: String(row.source_interface ?? ''),
    targetInterface: String(row.target_interface ?? ''),
    speedMbps: row.speed_mbps === null || row.speed_mbps === undefined ? null : Number(row.speed_mbps),
    linkType: String(row.link_type ?? 'physical'),
    confidence: Number(row.confidence ?? 0.5),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mapInterface(row: Record<string, unknown>): TopologyInterface {
  return {
    id: Number(row.id),
    nodeId: Number(row.node_id),
    name: String(row.name ?? ''),
    mac: String(row.mac ?? ''),
    ip: String(row.ip ?? ''),
    speedMbps: row.speed_mbps === null || row.speed_mbps === undefined ? null : Number(row.speed_mbps),
    status: String(row.status ?? 'unknown'),
    vlanId: row.vlan_id === null || row.vlan_id === undefined ? null : Number(row.vlan_id),
    ifType: String(row.if_type ?? 'ethernet'),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mapDeviceSummary(row: Record<string, unknown>): DeviceSummary {
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    ip: String(row.ip ?? ''),
    mac: String(row.mac ?? ''),
    hostname: String(row.hostname ?? ''),
    vendor: String(row.vendor ?? ''),
    model: String(row.model ?? ''),
    os: String(row.os ?? ''),
    deviceType: (row.device_type as DeviceType) ?? 'unknown',
    status: (row.status as DeviceStatus) ?? 'unknown',
    typeSource: String(row.type_source ?? 'unknown'),
    typeConfidence: Number(row.type_confidence ?? 0),
    subnet: String(row.subnet ?? ''),
  };
}
