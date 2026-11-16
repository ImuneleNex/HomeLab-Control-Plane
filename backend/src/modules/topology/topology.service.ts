import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import type { EventsService } from '../events/events.service.js';
import type { DeviceType, DeviceStatus } from '../../discovery/types.js';
import {
  discoverLldpNeighbors,
  discoverBridgeFdb,
  matchLldpLinks,
  matchMacLinks,
  type LinkCandidate,
  type LldpNeighbor,
  type BridgeFdbEntry,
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

const NODE_COLUMNS =
  'id, device_id, label, node_type, x, y, color, created_at, updated_at';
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
    const nodes = nodeRows.map((r) => {
      const n = mapNode(r);
      if (n.deviceId !== null) n.device = byDevice.get(n.deviceId) ?? null;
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

  /** Ensure every device has a topology node; drop orphaned nodes. */
  async syncFromDevices(): Promise<number[]> {
    const devices = await this.db.query<{ id: number; name: string; device_type: string }>(
      'SELECT id, name, device_type FROM devices',
    );
    // Remove nodes whose device no longer exists (deleted device).
    await this.db.execute(
      'DELETE FROM topology_nodes WHERE device_id IS NOT NULL AND device_id NOT IN (SELECT id FROM devices)',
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
      changes.push({ field: 'label', oldValue: current.label, newValue: patch.label });
    }
    if (patch.nodeType !== undefined && patch.nodeType !== current.nodeType) {
      sets.push('node_type = ?'); params.push(patch.nodeType);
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
      await this.db.execute(`UPDATE topology_nodes SET ${sets.join(', ')} WHERE id = ?`, params);
      for (const c of changes) await this.recordHistory(id, c.field, c.oldValue, c.newValue);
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

  async deleteNode(id: number): Promise<boolean> {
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
    return true;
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
        for (const c of changes) await this.recordHistory(srcNode, `edge.${c.field}`, c.oldValue, c.newValue);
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
    const now = nowIso();
    for (const p of positions) {
      await this.db.execute('UPDATE topology_nodes SET x = ?, y = ?, updated_at = ? WHERE id = ?', [
        p.x,
        p.y,
        now,
        p.id,
      ]);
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
      for (const c of changes) await this.recordHistory(current.nodeId, c.field, c.oldValue, c.newValue);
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
    await this.db.execute(
      'INSERT OR IGNORE INTO topology_node_groups (node_id, group_id) VALUES (?, ?)',
      [nodeId, groupId],
    );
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
    const rows = await this.db.query<{ name: string; value: number; unit: string }>(
      `SELECT name, value, unit FROM metrics
       WHERE host_id = ? AND name IN (?, ?, ?, ?, ?, ?, ?, ?)
       AND collected_at = (SELECT MAX(collected_at) FROM metrics WHERE host_id = ?)
       LIMIT 16`,
      [
        deviceId,
        'cpu.usage_percent', 'mem.usage_percent', 'mem.used_bytes', 'mem.total_bytes',
        'net.rx_bytes_per_sec', 'net.tx_bytes_per_sec', 'uptime.seconds', 'temp.celsius',
        deviceId,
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

    // LLDP neighbors for every candidate host (bounded concurrency).
    const neighborsByIp = new Map<string, LldpNeighbor[]>();
    const fdbByIp = new Map<string, BridgeFdbEntry[]>();
    const CONCURRENCY = 8;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, ips.length || 1) }, async () => {
      while (cursor < ips.length) {
        const ip = ips[cursor++]!;
        const [lldp, fdb] = await Promise.allSettled([
          discoverLldpNeighbors(ip, snmp),
          discoverBridgeFdb(ip, snmp),
        ]);
        if (lldp.status === 'fulfilled' && lldp.value.length > 0) neighborsByIp.set(ip, lldp.value);
        if (fdb.status === 'fulfilled' && fdb.value.length > 0) fdbByIp.set(ip, fdb.value);
      }
    });
    await Promise.all(workers);

    const lldpCandidates = matchLldpLinks(neighborsByIp, inventory);
    const macCandidates = matchMacLinks(fdbByIp, inventory);
    const candidates = mergeCandidates([...lldpCandidates, ...macCandidates]);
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
    const nodes = await this.db.query<{ id: number; device_id: number | null; label: string }>(
      'SELECT id, device_id, label FROM topology_nodes',
    );
    const byDevice = new Map<number, { id: number; label: string }>();
    for (const n of nodes) if (n.device_id !== null) byDevice.set(Number(n.device_id), n);
    let created = 0;
    const now = nowIso();
    for (const c of candidates) {
      const src = c.sourceIp ? byDevice.get(Number(c.sourceIp)) : undefined;
      const tgt = c.targetIp ? byDevice.get(Number(c.targetIp)) : undefined;
      if (!src || !tgt || src.id === tgt.id) continue;
      const existing = await this.db.queryOne<{ id: number }>(
        `SELECT id FROM topology_edges
         WHERE (source_node_id = ? AND target_node_id = ?) OR (source_node_id = ? AND target_node_id = ?)`,
        [src.id, tgt.id, tgt.id, src.id],
      );
      if (existing) {
        await this.db.execute(
          `UPDATE topology_edges SET
             kind = ?, source_interface = ?, target_interface = ?,
             confidence = ?, updated_at = ? WHERE id = ?`,
          [c.kind, c.sourceInterface, c.targetInterface, c.confidence, now, existing.id],
        );
        continue;
      }
      await this.db.execute(
        `INSERT INTO topology_edges
           (source_node_id, target_node_id, label, kind, source_interface, target_interface,
            speed_mbps, link_type, confidence, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'physical', ?, ?, ?)`,
        [src.id, tgt.id, '', c.kind, c.sourceInterface, c.targetInterface, c.confidence, now, now],
      );
      created++;
    }
    return created;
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
