import type {
  Alert, AlertRule, AuditEntry, AuthResult, Automation, AutomationRun, Capabilities,
  ContainerStats, Device, DeviceStats, DiscoveryCapabilities, DiscoveryRun, DiskRecord,
  DockerContainer, DockerHost, DockerImage, DockerInfo, DockerNetwork, DockerVolume,
  DiscoverJob, DiscoverStart, DomainEvent, FilesystemRecord, HostOverview, ImportResult,
  ManagedHost, MetricPoint, MetricSample, NodeDetail, NotificationChannel, NotificationDelivery,
  StorageSummaryHost, SystemCapabilities, SystemInfo, SystemStatus, TopologyEdge,
  TopologyGroup, TopologyInterface, TopologyNode, TopologySnapshot, User, ErrorBody,
} from './types';

// ---------- token storage ----------
// Only the short-lived access token is kept in JS storage. The refresh token
// lives in an HttpOnly cookie set by the backend and is never readable here.
const ACCESS_KEY = 'hcp.access';
const LEGACY_REFRESH_KEY = 'hcp.refresh';
try {
  // Clean up any refresh token persisted by older builds.
  localStorage.removeItem(LEGACY_REFRESH_KEY);
} catch {
  /* localStorage unavailable */
}

export function getAccessToken(): string | null {
  return localStorage.getItem(ACCESS_KEY);
}
export function setTokens(access: string): void {
  localStorage.setItem(ACCESS_KEY, access);
}
export function clearTokens(): void {
  localStorage.removeItem(ACCESS_KEY);
  localStorage.removeItem(LEGACY_REFRESH_KEY);
}

// ---------- low-level fetch ----------
export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface RequestOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  auth?: boolean;
}

let refreshing: Promise<string> | null = null;

async function refreshAccessToken(staleAccessToken: string | null): Promise<string> {
  const doRefresh = async (): Promise<string> => {
    // Another tab may already have refreshed while we waited for the lock.
    const latest = getAccessToken();
    if (latest && latest !== staleAccessToken) return latest;
    let res: Response;
    try {
      res = await fetch('/api/auth/refresh', {
        method: 'POST',
        credentials: 'same-origin',
      });
    } catch (err) {
      // Network-level failure (offline, DNS, aborted): the session is NOT
      // invalid — keep it so the next request retries once the backend is
      // reachable again.
      throw new ApiError(0, 'NETWORK_ERROR', err instanceof Error ? err.message : 'network error');
    }
    if (res.status === 401) {
      // The HttpOnly refresh cookie was revoked/expired. Drop the access
      // token so the UI goes back to the login screen.
      clearTokens();
      throw new ApiError(401, 'UNAUTHORIZED', 'refresh failed');
    }
    if (!res.ok) {
      // 5xx / proxy error: transient — keep the session, surface the failure.
      throw new ApiError(res.status, 'REFRESH_UNAVAILABLE', `refresh failed with HTTP ${res.status}`);
    }
    const body = (await res.json().catch(() => null)) as { accessToken?: string } | null;
    if (!body?.accessToken) {
      // Never store a half-shaped response.
      throw new ApiError(500, 'BAD_REFRESH_RESPONSE', 'unexpected refresh response');
    }
    setTokens(body.accessToken);
    return body.accessToken;
  };
  // Serialize refreshes across tabs (rotation revokes the previous cookie, so
  // two tabs racing the same HttpOnly cookie would trip replay detection).
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request('hlp-auth-refresh', () => doRefresh());
  }
  return doRefresh();
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  let token = opts.auth === false ? null : getAccessToken();
  if (token) headers['authorization'] = `Bearer ${token}`;

  const url = new URL(path, window.location.origin);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }

  const doFetch = (): Promise<Response> =>
    fetch(url, {
      method: opts.method ?? 'GET',
      credentials: 'same-origin',
      headers: {
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

  let res = await doFetch();

  // One automatic refresh-and-retry on 401 (expired access token).
  if (res.status === 401 && token && opts.auth !== false) {
    refreshing ??= refreshAccessToken(token).finally(() => {
      refreshing = null;
    });
    try {
      const fresh = await refreshing;
      headers['authorization'] = `Bearer ${fresh}`;
      res = await doFetch();
    } catch (err) {
      if (err instanceof ApiError && err.statusCode === 401) {
        // Definitive rejection. refreshAccessToken() already cleared the
        // tokens when THIS tab's refresh token was the rejected one; if they
        // are still present, another tab rotated the session — retry the
        // original request once with the fresh access token instead of
        // logging the user out.
        const retryAccess = getAccessToken();
        if (retryAccess) {
          headers['authorization'] = `Bearer ${retryAccess}`;
          res = await doFetch();
        } else {
          window.dispatchEvent(new Event('hcp:logout'));
        }
      } else {
        // Transient failure (network/5xx): the session is intact — surface
        // the error instead of forcing a logout.
        throw err;
      }
    }
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as ErrorBody | null;
    throw new ApiError(
      res.status,
      body?.error ?? 'error',
      Array.isArray(body?.message) ? body!.message.join('; ') : body?.message ?? `HTTP ${res.status}`,
    );
  }
  return res.json() as Promise<T>;
}

// ---------- typed endpoints ----------
export const api = {
  // auth
  login: (username: string, password: string) =>
    request<AuthResult>('/api/auth/login', { method: 'POST', body: { username, password }, auth: false }),
  register: (username: string, password: string, email: string) =>
    request<AuthResult>('/api/auth/register', { method: 'POST', body: { username, password, email }, auth: false }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST', auth: false }),
  me: () => request<{ user: User }>('/api/auth/me'),
  capabilities: () => request<Capabilities>('/api/auth/capabilities', { auth: false }),

  // users & audit
  users: () => request<{ users: User[] }>('/api/users'),
  createUser: (u: { username: string; email?: string; password: string; role: string }) =>
    request<{ id: number }>('/api/users', { method: 'POST', body: u }),
  updateUser: (id: number, patch: { email?: string; password?: string; role?: string; isActive?: boolean }) =>
    request<{ ok: boolean }>(`/api/users/${id}`, { method: 'PUT', body: patch }),
  deleteUser: (id: number) => request<{ ok: boolean }>(`/api/users/${id}`, { method: 'DELETE' }),
  audit: (limit = 100) => request<{ entries: AuditEntry[] }>(`/api/audit?limit=${limit}`),

  // devices
  devices: (q: { status?: string; search?: string; limit?: number } = {}) =>
    request<{ devices: Device[]; total: number }>('/api/devices', { query: q }),
  device: (id: number) => request<{ device: Device }>(`/api/devices/${id}`),
  createDevice: (d: Partial<Device>) => request<{ device: Device }>('/api/devices', { method: 'POST', body: d }),
  updateDevice: (id: number, d: Partial<Device>) => request<{ device: Device }>(`/api/devices/${id}`, { method: 'PUT', body: d }),
  deleteDevice: (id: number) => request<{ ok: boolean }>(`/api/devices/${id}`, { method: 'DELETE' }),
  deviceHistory: (id: number, limit = 500) =>
    request<{ history: Array<{ status: string; latencyMs: number | null; collectedAt: string }> }>(
      `/api/devices/${id}/history?limit=${limit}`,
    ),
  deviceStats: () => request<DeviceStats>('/api/devices/stats'),

  // discovery
  discoveryCapabilities: () => request<DiscoveryCapabilities>('/api/discovery/capabilities'),
  startScan: (subnets?: string[], snmp = false) =>
    request<{ runId: number; status: string; subnets: string[] }>('/api/discovery/scan', { method: 'POST', body: { subnets, snmp } }),
  discoveryRuns: (limit = 25) => request<{ runs: DiscoveryRun[] }>(`/api/discovery/runs?limit=${limit}`),
  runWatchdog: () => request<{ ok: boolean }>('/api/discovery/watchdog', { method: 'POST' }),

  // topology
  topology: () => request<TopologySnapshot>('/api/topology'),
  syncTopology: () => request<{ synced: boolean; created: number }>('/api/topology/sync', { method: 'POST' }),
  topologyNodeDetail: (id: number) => request<NodeDetail>(`/api/topology/nodes/${id}`),
  createTopologyNode: (n: { deviceId?: number | null; label: string; nodeType?: string; x?: number; y?: number; color?: string }) =>
    request<{ node: TopologyNode }>('/api/topology/nodes', { method: 'POST', body: n }),
  updateTopologyNode: (id: number, patch: { label?: string; nodeType?: string; x?: number; y?: number; color?: string }) =>
    request<{ node: TopologyNode }>(`/api/topology/nodes/${id}`, { method: 'PUT', body: patch }),
  deleteTopologyNode: (id: number) => request<{ ok: boolean }>(`/api/topology/nodes/${id}`, { method: 'DELETE' }),
  createTopologyEdge: (e: {
    sourceNodeId: number; targetNodeId: number; label?: string;
    sourceInterface?: string; targetInterface?: string;
    speedMbps?: number | null; linkType?: 'physical' | 'logical'; confidence?: number;
  }) => request<{ edge: TopologyEdge }>('/api/topology/edges', { method: 'POST', body: e }),
  updateTopologyEdge: (id: number, patch: {
    label?: string; sourceInterface?: string; targetInterface?: string;
    speedMbps?: number | null; linkType?: 'physical' | 'logical'; confidence?: number;
  }) => request<{ edge: TopologyEdge }>(`/api/topology/edges/${id}`, { method: 'PUT', body: patch }),
  deleteTopologyEdge: (id: number) => request<{ ok: boolean }>(`/api/topology/edges/${id}`, { method: 'DELETE' }),
  saveTopologyLayout: (positions: Array<{ id: number; x: number; y: number }>) =>
    request<{ ok: boolean }>('/api/topology/layout', { method: 'PUT', body: { positions } }),

  // topology: interfaces
  topologyInterfaces: (nodeId?: number) =>
    request<{ interfaces: TopologyInterface[] }>(`/api/topology/interfaces${nodeId ? `?nodeId=${nodeId}` : ''}`),
  createTopologyInterface: (i: {
    nodeId: number; name: string; mac?: string; ip?: string; speedMbps?: number | null;
    status?: string; vlanId?: number | null; ifType?: string;
  }) => request<{ interface: TopologyInterface }>('/api/topology/interfaces', { method: 'POST', body: i }),
  updateTopologyInterface: (id: number, patch: {
    name?: string; mac?: string; ip?: string; speedMbps?: number | null;
    status?: string; vlanId?: number | null; ifType?: string;
  }) => request<{ interface: TopologyInterface }>(`/api/topology/interfaces/${id}`, { method: 'PUT', body: patch }),
  deleteTopologyInterface: (id: number) => request<{ ok: boolean }>(`/api/topology/interfaces/${id}`, { method: 'DELETE' }),

  // topology: groups
  topologyGroups: () => request<{ groups: TopologyGroup[] }>('/api/topology/groups'),
  createTopologyGroup: (g: { name: string; description?: string; color?: string }) =>
    request<{ group: TopologyGroup }>('/api/topology/groups', { method: 'POST', body: g }),
  updateTopologyGroup: (id: number, patch: { name?: string; description?: string; color?: string }) =>
    request<{ group: TopologyGroup }>(`/api/topology/groups/${id}`, { method: 'PUT', body: patch }),
  deleteTopologyGroup: (id: number) => request<{ ok: boolean }>(`/api/topology/groups/${id}`, { method: 'DELETE' }),
  assignNodeToGroup: (nodeId: number, groupId: number) =>
    request<{ ok: boolean }>(`/api/topology/nodes/${nodeId}/groups/${groupId}`, { method: 'POST' }),
  unassignNodeFromGroup: (nodeId: number, groupId: number) =>
    request<{ ok: boolean }>(`/api/topology/nodes/${nodeId}/groups/${groupId}`, { method: 'DELETE' }),

  // topology: import (batch, transactional)
  importTopology: (payload: {
    nodes: Array<{ id: number; label: string; nodeType?: string; x?: number; y?: number; color?: string }>;
    edges: Array<{ sourceNodeId: number; targetNodeId: number; label?: string; linkType?: 'physical' | 'logical'; speedMbps?: number | null; confidence?: number }>;
    groups: Array<{ name: string; description?: string; color?: string; nodeIds?: number[] }>;
  }) => request<ImportResult>('/api/topology/import', { method: 'POST', body: payload }),

  // topology: discovery (job registry)
  discoverLinks: () =>
    request<DiscoverStart>('/api/topology/discover-links', { method: 'POST' }),
  discoverJob: (jobId: string) =>
    request<DiscoverJob>(`/api/topology/discover-links/${jobId}`),

  // topology: hidden (device-backed) nodes
  hiddenNodes: () =>
    request<{ nodes: TopologyNode[] }>('/api/topology/nodes/hidden'),
  unhideNode: (id: number) =>
    request<{ ok: boolean }>(`/api/topology/nodes/${id}/unhide`, { method: 'POST' }),

  // docker
  dockerHosts: () => request<{ hosts: DockerHost[] }>('/api/docker/hosts'),
  createDockerHost: (h: { name: string; description?: string; host: string; port?: number; protocol?: string; tlsRejectUnauthorized?: boolean; enabled?: boolean }) =>
    request<{ host: DockerHost }>('/api/docker/hosts', { method: 'POST', body: h }),
  updateDockerHost: (id: number, h: Partial<{ name: string; host: string; port: number; protocol: string; tlsRejectUnauthorized: boolean; enabled: boolean }>) =>
    request<{ host: DockerHost }>(`/api/docker/hosts/${id}`, { method: 'PUT', body: h }),
  deleteDockerHost: (id: number) => request<{ ok: boolean }>(`/api/docker/hosts/${id}`, { method: 'DELETE' }),
  testDockerHost: (id: number) => request<Record<string, unknown>>(`/api/docker/hosts/${id}/test`, { method: 'POST' }),
  containers: (hostId: number) => request<{ host: { id: number; name: string }; containers: DockerContainer[] }>(
    `/api/docker/hosts/${hostId}/containers`,
  ),
  container: (hostId: number, cid: string) =>
    request<{ container: Record<string, unknown> & { stats: ContainerStats } }>(`/api/docker/hosts/${hostId}/containers/${cid}`),
  containerLogs: (hostId: number, cid: string, tail = 200) =>
    request<{ logs: string }>(`/api/docker/hosts/${hostId}/containers/${cid}/logs?tail=${tail}`),
  containerAction: (hostId: number, cid: string, action: 'start' | 'stop' | 'restart' | 'pause' | 'unpause') =>
    request<{ ok: boolean }>(`/api/docker/hosts/${hostId}/containers/${cid}/${action}`, { method: 'POST' }),
  removeContainer: (hostId: number, cid: string, force = true) =>
    request<{ ok: boolean }>(`/api/docker/hosts/${hostId}/containers/${cid}?force=${force}`, { method: 'DELETE' }),
  images: (hostId: number) => request<{ images: DockerImage[] }>(`/api/docker/hosts/${hostId}/images`),
  volumes: (hostId: number) => request<{ volumes: DockerVolume[] }>(`/api/docker/hosts/${hostId}/volumes`),
  networks: (hostId: number) => request<{ networks: DockerNetwork[] }>(`/api/docker/hosts/${hostId}/networks`),
  dockerInfo: (hostId: number) => request<{ info: DockerInfo }>(`/api/docker/hosts/${hostId}/info`),

  // monitoring
  monitoringHosts: () => request<{ hosts: ManagedHost[] }>('/api/monitoring/hosts'),
  createMonitoringHost: (h: { name: string; address: string; hostType?: string; agentUrl?: string; scrapeIntervalMs?: number; enabled?: boolean }) =>
    request<{ host: ManagedHost & { agentToken?: string } }>('/api/monitoring/hosts', { method: 'POST', body: h }),
  updateMonitoringHost: (id: number, h: Partial<ManagedHost>) =>
    request<{ host: ManagedHost }>(`/api/monitoring/hosts/${id}`, { method: 'PUT', body: h }),
  deleteMonitoringHost: (id: number) => request<{ ok: boolean }>(`/api/monitoring/hosts/${id}`, { method: 'DELETE' }),
  rotateToken: (id: number) => request<{ ok: boolean; agentToken?: string }>(`/api/monitoring/hosts/${id}/rotate-token`, { method: 'POST' }),
  collectNow: () => request<{ ok: boolean; scraped: number }>('/api/monitoring/collect', { method: 'POST' }),
  overview: () => request<{ hosts: HostOverview[] }>('/api/monitoring/overview'),
  metricLatest: (hostId: number, names?: string[]) =>
    request<{ metrics: MetricSample[] }>(`/api/monitoring/hosts/${hostId}/metrics/latest`, {
      query: names ? { names: names.join(',') } : undefined,
    }),
  metricRange: (hostId: number, name: string, from: string, to: string, limit = 2000) =>
    request<{ host: { id: number; name: string }; metric: string; points: MetricPoint[] }>(
      `/api/monitoring/hosts/${hostId}/metrics?name=${encodeURIComponent(name)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=${limit}`,
    ),
  metricNames: (hostId: number) => request<{ names: string[] }>(`/api/monitoring/hosts/${hostId}/metrics/names`),

  // storage
  disks: (hostId: number) => request<{ host: { id: number; name: string }; disks: DiskRecord[] }>(`/api/storage/hosts/${hostId}/disks`),
  filesystems: (hostId: number) =>
    request<{ host: { id: number; name: string }; filesystems: FilesystemRecord[] }>(`/api/storage/hosts/${hostId}/filesystems`),
  storageSummary: () => request<{ hosts: StorageSummaryHost[]; totals: { totalBytes: number; usedBytes: number; smartFailures: number } }>('/api/storage/summary'),

  // alerts
  alertRules: () => request<{ rules: AlertRule[] }>('/api/alerts/rules'),
  createAlertRule: (r: { name: string; description?: string; severity: string; condition: Record<string, unknown>; enabled?: boolean; cooldownSeconds?: number; throttleSeconds?: number }) =>
    request<{ rule: AlertRule }>('/api/alerts/rules', { method: 'POST', body: r }),
  updateAlertRule: (id: number, r: Partial<AlertRule>) =>
    request<{ rule: AlertRule }>(`/api/alerts/rules/${id}`, { method: 'PUT', body: r }),
  deleteAlertRule: (id: number) => request<{ ok: boolean }>(`/api/alerts/rules/${id}`, { method: 'DELETE' }),
  channels: () => request<{ channels: NotificationChannel[] }>('/api/alerts/channels'),
  createChannel: (c: { name: string; type: string; config: Record<string, unknown>; enabled?: boolean }) =>
    request<{ channel: NotificationChannel }>('/api/alerts/channels', { method: 'POST', body: c }),
  updateChannel: (id: number, c: Partial<NotificationChannel>) =>
    request<{ channel: NotificationChannel }>(`/api/alerts/channels/${id}`, { method: 'PUT', body: c }),
  deleteChannel: (id: number) => request<{ ok: boolean }>(`/api/alerts/channels/${id}`, { method: 'DELETE' }),
  testChannel: (id: number) => request<Record<string, unknown>>(`/api/alerts/channels/${id}/test`, { method: 'POST' }),
  alerts: (q: { status?: string; severity?: string; limit?: number } = {}) =>
    request<{ alerts: Alert[] }>('/api/alerts', { query: q }),
  acknowledgeAlert: (id: number) => request<{ alert: Alert }>(`/api/alerts/${id}/acknowledge`, { method: 'PATCH' }),
  resolveAlert: (id: number) => request<{ alert: Alert }>(`/api/alerts/${id}/resolve`, { method: 'PATCH' }),
  // notification delivery log (P2.19)
  notifications: (limit = 50) => request<{ notifications: NotificationDelivery[] }>(`/api/alerts/notifications?limit=${limit}`),

  // automation
  automations: () => request<{ automations: Automation[] }>('/api/automations'),
  createAutomation: (a: Partial<Automation>) => request<{ automation: Automation }>('/api/automations', { method: 'POST', body: a }),
  updateAutomation: (id: number, a: Partial<Automation>) =>
    request<{ automation: Automation }>(`/api/automations/${id}`, { method: 'PUT', body: a }),
  deleteAutomation: (id: number) => request<{ ok: boolean }>(`/api/automations/${id}`, { method: 'DELETE' }),
  automationRuns: (automationId?: number, limit = 50) =>
    request<{ runs: AutomationRun[] }>('/api/automations/runs', { query: { automationId, limit } }),
  testAutomation: (id: number) => request<{ ok: boolean; conditionMet: boolean; message: string }>(`/api/automations/${id}/test`, { method: 'POST' }),

  // events
  events: (limit = 100) => request<{ events: DomainEvent[] }>(`/api/events?limit=${limit}`),
  latestEventId: () => request<{ latestId: string }>('/api/events/latest-id'),

  // system
  systemStatus: () => request<SystemStatus>('/api/system/status'),
  systemInfo: () => request<SystemInfo>('/api/system/info'),
  systemCapabilities: () => request<SystemCapabilities>('/api/system/capabilities'),
  health: () => request<{ ok: boolean; time: string }>('/api/health', { auth: false }),
};
