import type { DeviceType, DeviceStatus } from '../../discovery/types.js';
import type {
  DeviceSummary,
  SubnetInfo,
  TopologyEdge,
  TopologyInterface,
  TopologyNode,
} from './topology.types.js';

/**
 * Pure row → domain mappers and small helpers shared by the topology
 * modules. Extracted from topology.service.ts; nothing here touches the DB.
 */

/** Derive a /24 subnet label from an IPv4 address (or '' if not parseable). */
export function deriveSubnet(ip: string): string {
  const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip);
  return m ? `${m[1]}.0/24` : '';
}

export function detectSubnets(ips: string[]): SubnetInfo[] {
  const counts = new Map<string, number>();
  for (const ip of ips) {
    const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip);
    if (m) counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([prefix, count]) => ({ subnet: `${prefix}.0/24`, deviceCount: count }))
    .sort((a, b) => b.deviceCount - a.deviceCount);
}

export function randomPos(): number {
  return Math.round(80 + Math.random() * 520);
}

export function num(v: number | undefined): number | null {
  return v === undefined || Number.isNaN(v) ? null : v;
}

export function mapNode(row: Record<string, unknown>): TopologyNode {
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

export function mapEdge(row: Record<string, unknown>): TopologyEdge {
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

export function mapInterface(row: Record<string, unknown>): TopologyInterface {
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

export function mapDeviceSummary(row: Record<string, unknown>): DeviceSummary {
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
