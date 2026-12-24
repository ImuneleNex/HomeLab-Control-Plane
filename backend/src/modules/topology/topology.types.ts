import type { DeviceType, DeviceStatus } from '../../discovery/types.js';

/**
 * Domain types, shared row-column constants and errors for the topology
 * module. Split out of topology.service.ts so the service and its helper
 * modules (mappers, import, link discovery, sync) share one definition.
 */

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

export const NODE_COLUMNS =
  'id, device_id, label, node_type, x, y, color, hidden, created_at, updated_at';
export const EDGE_COLUMNS =
  'id, source_node_id, target_node_id, label, kind, source_interface, target_interface, speed_mbps, link_type, confidence, created_at, updated_at';
