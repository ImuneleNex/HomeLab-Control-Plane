export type DeviceType =
  | 'router'
  | 'switch'
  | 'firewall'
  | 'server'
  | 'nas'
  | 'workstation'
  | 'laptop'
  | 'smartphone'
  | 'printer'
  | 'ap'
  | 'iot'
  | 'camera'
  | 'tv'
  | 'speaker'
  | 'vm'
  | 'unknown';

export type DeviceStatus = 'online' | 'offline' | 'unknown';

export interface DiscoveredDevice {
  ip: string;
  mac: string;
  hostname: string;
  vendor: string;
  deviceType: DeviceType;
  os: string;
  status: DeviceStatus;
  latencyMs: number | null;
  /** Classification provenance (method) and confidence. */
  model?: string;
  typeSource?: string;
  typeConfidence?: number;
  /** Extra facts gathered from SNMP/LLDP etc. */
  metadata: Record<string, unknown>;
}

export interface ScanOptions {
  timeoutMs: number;
  concurrency: number;
  /** also query SNMP on found hosts (only if snmp community configured) */
  snmp?: boolean;
  /** P2.22: cap on concurrent SNMP enrichment probes (default 8). */
  snmpConcurrency?: number;
}

export interface ScanCapabilities {
  ping: boolean;
  arp: boolean;
  reverseDns: boolean;
  snmp: boolean;
  lldp: boolean;
  platform: string;
}
