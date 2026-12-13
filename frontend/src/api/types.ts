// Shared API types — mirrors the backend response shapes.

export type Role = 'admin' | 'operator' | 'viewer';
export type Severity = 'info' | 'warning' | 'critical';
export type DeviceStatus = 'online' | 'offline' | 'unknown';
export type DeviceType =
  | 'router' | 'switch' | 'firewall' | 'server' | 'nas' | 'workstation'
  | 'laptop' | 'smartphone' | 'printer' | 'ap' | 'iot' | 'camera' | 'tv'
  | 'speaker' | 'vm' | 'unknown';

// ---------- auth ----------
export interface User {
  id: number;
  username: string;
  email: string;
  role: Role;
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  user: User;
}

export interface Capabilities {
  registration: boolean;
  providers: string[];
}

// ---------- devices ----------
export interface Device {
  id: number;
  name: string;
  ip: string;
  mac: string;
  hostname: string;
  vendor: string;
  deviceType: DeviceType;
  os: string;
  status: DeviceStatus;
  source: 'discovered' | 'manual';
  notes: string;
  isManaged: boolean;
  isMonitored: boolean;
  model: string;
  typeSource: string;
  typeConfidence: number;
  subnet: string;
  metadata: Record<string, unknown>;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface DeviceStats {
  online: number;
  offline: number;
  unknown: number;
  total: number;
}

// ---------- discovery ----------
export interface DiscoveryCapabilities {
  ping: boolean;
  arp: boolean;
  reverseDns: boolean;
  snmp: boolean;
  lldp: boolean;
  platform: string;
}

export interface DiscoveryRun {
  id: number;
  subnet: string;
  startedAt: string;
  finishedAt: string | null;
  status: 'running' | 'completed' | 'failed';
  foundCount: number;
  error: string;
  createdBy: number | null;
}

// ---------- topology ----------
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
  linkType: 'physical' | 'logical' | null;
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

export interface DiscoverJob {
  status: 'running' | 'done' | 'error';
  jobId: string;
  startedAt: string;
  finishedAt: string | null;
  lldp: number;
  mac: number;
  created: number;
  error: string | null;
}

export interface DiscoverStart {
  status: string;
  jobId: string;
  message: string;
}

export interface ImportResult {
  ok: boolean;
  nodes: number;
  edges: number;
  groups: number;
}

// ---------- docker ----------
export interface DockerHost {
  id: number;
  name: string;
  description: string;
  host: string;
  port: number;
  protocol: 'tcp' | 'tls' | 'socket';
  /** Verify the TLS certificate chain (default true); opt-out for self-signed certs. */
  tlsRejectUnauthorized: boolean;
  enabled: boolean;
  lastOkAt: string | null;
  lastError: string;
  createdAt: string;
  updatedAt: string;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: number;
  ports: Array<{ ip: string; private: number; public: number; type: string }>;
  labels: Record<string, string>;
  restartCount: number;
}

export interface ContainerStats {
  cpuPercent: number;
  memUsage: number;
  memLimit: number;
  memPercent: number;
  netIn: number;
  netOut: number;
  blockRead: number;
  blockWrite: number;
  pids: number;
  collectedAt: string;
}

export interface DockerImage {
  id: string;
  tags: string[] | null;
  size: number;
  created: number;
  labels: Record<string, string>;
}

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
  labels: Record<string, string>;
  scope: string;
}

export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  containers: number;
}

export interface DockerInfo {
  name: string;
  version: string;
  os: string;
  cpus: number;
  memoryBytes: number;
  images: number;
  containers: number;
  running: number;
  storageDriver: string;
}

// ---------- monitoring ----------
export type HostType = 'agent' | 'node_exporter';

export interface ManagedHost {
  id: number;
  name: string;
  address: string;
  hostType: HostType;
  agentUrl: string;
  scrapeIntervalMs: number;
  enabled: boolean;
  lastOkAt: string | null;
  lastError: string;
  createdAt: string;
  updatedAt: string;
}

export interface MetricSample {
  name: string;
  value: number;
  unit: string;
  labels: Record<string, string>;
  collectedAt: string;
}

export interface MetricPoint {
  t: string;
  v: number;
  labels: Record<string, string>;
}

export interface HostOverview {
  host: { id: number; name: string; hostType: HostType; status: 'ok' | 'degraded' | 'unknown' };
  lastOkAt: string | null;
  lastError: string;
  overview: {
    cpu: number | null;
    memUsagePercent: number | null;
    memUsedBytes: number | null;
    memTotalBytes: number | null;
    netRx: number | null;
    netTx: number | null;
    load1: number | null;
    uptimeSeconds: number | null;
    disks: Record<string, number>;
    temps: Record<string, number>;
  };
  updatedAt: string | null;
}

// ---------- storage ----------
export interface DiskRecord {
  id: number;
  hostId: number;
  device: string;
  model: string;
  serial: string;
  sizeBytes: number;
  kind: string;
  status: string;
  smartOk: boolean | null;
  smart: Record<string, unknown>;
  updatedAt: string;
}

export interface FilesystemRecord {
  id: number;
  hostId: number;
  mountPoint: string;
  device: string;
  fsType: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  updatedAt: string;
}

export interface StorageSummaryHost {
  host: { id: number; name: string };
  totalBytes: number;
  usedBytes: number;
  disks: number;
  smartFailures: number;
}

// ---------- alerts ----------
export interface AlertRule {
  id: number;
  name: string;
  description: string;
  severity: Severity;
  condition: Record<string, unknown>;
  enabled: boolean;
  cooldownSeconds: number;
  throttleSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationChannel {
  id: number;
  name: string;
  type: 'telegram' | 'webhook';
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Alert {
  id: number;
  ruleId: number | null;
  hostId: number | null;
  severity: Severity;
  status: 'open' | 'acknowledged' | 'resolved';
  message: string;
  data: Record<string, unknown>;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: number | null;
  resolvedAt: string | null;
}

/** P2.19: one notification-delivery attempt (written by notifyChannels). */
export interface NotificationDelivery {
  id: number;
  alertId: number;
  channelId: number;
  channelName: string;
  channelType: string;
  status: 'sent' | 'failed';
  error: string;
  sentAt: string | null;
  alertMessage: string;
}

// ---------- automation ----------
export interface AutomationAction {
  type: 'notify' | 'create_alert' | 'docker_restart' | 'docker_start' | 'docker_stop' | 'webhook';
  channelId?: number;
  message?: string;
  severity?: Severity;
  hostId?: number;
  containerName?: string;
  url?: string;
  payload?: Record<string, unknown>;
}

export interface Automation {
  id: number;
  name: string;
  description: string;
  trigger: Record<string, unknown>;
  condition: Record<string, unknown>;
  actions: AutomationAction[];
  enabled: boolean;
  maxExecutionsPerHour: number;
  cooldownSeconds: number;
  runCount: number;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRun {
  id: number;
  automationId: number;
  automationName: string;
  status: 'completed' | 'failed' | 'skipped';
  error: string;
  startedAt: string;
  finishedAt: string | null;
}

// ---------- events / audit ----------
export interface DomainEvent {
  id: string;
  type: string;
  severity: Severity;
  sourceType: string;
  sourceId: string | number;
  message: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface AuditEntry {
  id: number;
  userId: number | null;
  username: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  ip: string;
  userAgent: string;
  details: Record<string, unknown>;
  createdAt: string;
}

// ---------- system ----------
export interface SystemStatus {
  status: string;
  counts: {
    users: number;
    devices: number;
    dockerHosts: number;
    managedHosts: number;
    openAlerts: number;
    events: number;
  };
  time: string;
}

export interface SystemInfo {
  name: string;
  version: string;
  node: string;
  platform: string;
  arch: string;
  dbDriver: string;
  redis: boolean;
  uptime: number;
}

export interface SystemCapabilities {
  discovery: { ping: boolean; arp: boolean; reverseDns: boolean; snmp: boolean };
  docker: boolean;
  monitoring: { agent: boolean; nodeExporter: boolean };
  alerting: { telegram: boolean; webhook: boolean };
  automation: boolean;
}

export interface ErrorBody {
  error: string;
  message: string | string[];
  statusCode: number;
}
