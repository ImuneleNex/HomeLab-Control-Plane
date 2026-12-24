/**
 * Shared types for SNMP-based physical link discovery. Split out of
 * links.ts so the session, LLDP, FDB and matching modules share one
 * definition.
 */

export interface LinkCandidate {
  /** IP of the device that owns the interface. */
  sourceIp: string;
  sourceInterface: string;
  /** IP of the matched remote device ('' if not matched to inventory). */
  targetIp: string;
  targetInterface: string;
  speedMbps: number | null;
  kind: 'lldp' | 'snmp';
  confidence: number;
}

export interface LldpNeighbor {
  localPortId: string;
  localPortDescr: string;
  remoteChassisId: string;
  remotePortId: string;
  remotePortDescr: string;
  remoteSysName: string;
  remoteSysDescr: string;
  remoteManAddr: string;
}

export interface BridgeFdbEntry {
  /** Normalized lowercase MAC. */
  mac: string;
  port: number;
  ifIndex: number;
  /** Optional interface name (from dot1dBasePortIfIndex → ifName). */
  ifName: string;
}

export interface DiscoveredInterface {
  ifIndex: number;
  name: string;
  ifType: string;
  speedMbps: number | null;
  mac: string;
  status: 'up' | 'down' | 'unknown';
}

export interface InventoryDevice {
  ip: string;
  mac: string;
  hostname: string;
  name: string;
}

export interface SnmpSessionLike {
  get(oids: string[], cb: (err: unknown, vars?: Array<{ value: unknown }>) => void): void;
  walk(oid: string, maxRepetitions: number, feed: (vbs: Array<{ oid: string; value: unknown }>) => void, done: (err: unknown) => void): void;
  close(): void;
}

export interface SnmpOptions {
  enabled: boolean;
  community?: string;
  v3?: { user: string; authKey?: string; privKey?: string };
  timeoutMs?: number;
}
