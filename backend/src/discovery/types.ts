export type DeviceType =
  | 'router'
  | 'switch'
  | 'server'
  | 'workstation'
  | 'nas'
  | 'iot'
  | 'printer'
  | 'phone'
  | 'laptop'
  | 'tablet'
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
  /** Extra facts gathered from SNMP/LLDP etc. */
  metadata: Record<string, unknown>;
}

export interface ScanOptions {
  timeoutMs: number;
  concurrency: number;
  /** also query SNMP on found hosts (only if snmp community configured) */
  snmp?: boolean;
}

export interface ScanCapabilities {
  ping: boolean;
  arp: boolean;
  reverseDns: boolean;
  snmp: boolean;
  lldp: boolean;
  platform: string;
}
