import { logger } from '../logger.js';

/**
 * Physical link discovery over SNMP:
 *  - LLDP-MIB (IEEE 802.1AB) — direct neighbor records (remote chassis/port/sysName)
 *  - BRIDGE-MIB / Q-BRIDGE-MIB — forwarding database (MAC → port) of switches
 *
 * Discovery never fabricates links: only records backed by actual SNMP data
 * are emitted, and every candidate carries a confidence level and the kind
 * of evidence that produced it ('lldp' | 'snmp').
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

export interface InventoryDevice {
  ip: string;
  mac: string;
  hostname: string;
  name: string;
}

/** LLDP-MIB OIDs. */
const OID_LLDP_LOCAL_PORT = '1.0.8802.1.1.2.1.3.7.1.3'; // lldpLocalPortId
const OID_LLDP_LOCAL_DESCR = '1.0.8802.1.1.2.1.3.7.1.4'; // lldpLocalPortDescr
const OID_LLDP_REM_CHASSIS = '1.0.8802.1.1.2.1.4.1.1.5'; // lldpRemChassisId
const OID_LLDP_REM_PORT = '1.0.8802.1.1.2.1.4.1.1.7'; // lldpRemPortId
const OID_LLDP_REM_PORT_DESCR = '1.0.8802.1.1.2.1.4.1.1.8'; // lldpRemPortDescr
const OID_LLDP_REM_SYSNAME = '1.0.8802.1.1.2.1.4.1.1.9'; // lldpRemSysName
const OID_LLDP_REM_SYSDESCR = '1.0.8802.1.1.2.1.4.1.1.10'; // lldpRemSysDescr
const OID_LLDP_REM_MANADDR = '1.0.8802.1.1.2.1.4.2.1.4'; // lldpRemManAddr

/** BRIDGE-MIB OIDs. */
const OID_DOT1D_BASE_PORT_IFINDEX = '1.3.6.1.2.1.17.1.4.1.2'; // dot1dBasePortIfIndex
const OID_DOT1D_TP_FDB_MAC = '1.3.6.1.2.1.17.4.3.1.1'; // dot1dTpFdbAddress
const OID_DOT1D_TP_FDB_PORT = '1.3.6.1.2.1.17.4.3.1.2'; // dot1dTpFdbPort
const OID_IF_NAME = '1.3.6.1.2.1.31.1.1.1.1'; // ifName

export interface SnmpSessionLike {
  get(oids: string[], cb: (err: unknown, vars?: Array<{ value: unknown }>) => void): void;
  walk(oid: string, maxRepetitions: number, feed: (vbs: Array<{ oid: string; value: unknown }>) => void, done: (err: unknown) => void): void;
  close(): void;
}

/** Create an SNMP v2c/v3 session (mirrors SnmpProbe session creation). */
export async function createSnmpSession(
  ip: string,
  opts: SnmpOptions,
): Promise<{ session: SnmpSessionLike; close(): void } | null> {
  if (!opts.enabled) return null;
  try {
    const snmp = await import('net-snmp');
    const timeout = opts.timeoutMs ?? 2500;
    const community = opts.community ?? 'public';
    let session: unknown;
    if (opts.v3?.user) {
      const { user, authKey, privKey } = opts.v3;
      session = snmp.createV3Session(ip, user, {
        authProtocol: authKey ? snmp.AuthProtocol.sha : undefined,
        authKey: authKey ?? '',
        privProtocol: privKey ? snmp.PrivProtocol.aes : undefined,
        privKey: privKey ?? '',
        timeouts: [timeout],
      });
    } else {
      session = snmp.createSession(ip, community, { timeout, retries: 0 });
    }
    return { session: session as SnmpSessionLike, close: () => (session as { close(): void }).close() };
  } catch (err) {
    logger.debug({ ip, err: (err as Error).message }, 'snmp session create failed');
    return null;
  }
}

export interface SnmpOptions {
  enabled: boolean;
  community?: string;
  v3?: { user: string; authKey?: string; privKey?: string };
  timeoutMs?: number;
}

/** Walk a table OID, collecting (fullOid, value) rows. */
async function walkTable(
  session: SnmpSessionLike,
  oid: string,
  timeoutMs: number,
): Promise<Array<{ oid: string; value: string }>> {
  return new Promise((resolve, reject) => {
    const rows: Array<{ oid: string; value: string }> = [];
    const timer = setTimeout(() => reject(new Error('walk timeout')), timeoutMs);
    try {
      session.walk(
        oid,
        25,
        (vbs) => {
          for (const vb of vbs) {
            rows.push({ oid: vb.oid, value: String(vb.value) });
          }
        },
        (err) => {
          clearTimeout(timer);
          if (err) reject(err as Error);
          else resolve(rows);
        },
      );
    } catch (err) {
      clearTimeout(timer);
      reject(err as Error);
    }
  });
}

/** Read a single scalar OID. */
function getOid(session: SnmpSessionLike, oid: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(''), timeoutMs);
    session.get([oid], (err, vars) => {
      clearTimeout(timer);
      if (err || !vars?.[0]) return resolve('');
      resolve(String(vars[0].value ?? ''));
    });
  });
}

/**
 * Discover LLDP neighbors of one device. Returns raw neighbor records.
 * Never throws — network errors produce [].
 */
export async function discoverLldpNeighbors(ip: string, opts: SnmpOptions): Promise<LldpNeighbor[]> {
  const handle = await createSnmpSession(ip, opts);
  if (!handle) return [];
  const { session, close } = handle;
  const timeout = opts.timeoutMs ?? 4000;
  try {
    const results = await Promise.allSettled([
      walkTable(session, OID_LLDP_LOCAL_PORT, timeout),
      walkTable(session, OID_LLDP_LOCAL_DESCR, timeout),
      walkTable(session, OID_LLDP_REM_CHASSIS, timeout),
      walkTable(session, OID_LLDP_REM_PORT, timeout),
      walkTable(session, OID_LLDP_REM_PORT_DESCR, timeout),
      walkTable(session, OID_LLDP_REM_SYSNAME, timeout),
      walkTable(session, OID_LLDP_REM_SYSDESCR, timeout),
      walkTable(session, OID_LLDP_REM_MANADDR, timeout),
    ]);
    const localPorts = fulfilled(results[0]) ?? [];
    const localDescr = fulfilled(results[1]) ?? [];
    const chassis = fulfilled(results[2]) ?? [];
    const rPort = fulfilled(results[3]) ?? [];
    const rPortDescr = fulfilled(results[4]) ?? [];
    const sysName = fulfilled(results[5]) ?? [];
    const sysDescr = fulfilled(results[6]) ?? [];
    const manAddr = fulfilled(results[7]) ?? [];
    const portId = indexByLocalPort(localPorts);
    const portDescr = indexByLocalPort(localDescr);

    // Remote table index: lldpRemTableIndex . lldpRemLocalPortNum . lldpRemIndex
    const keys = new Set<string>();
    for (const r of [...chassis, ...rPort, ...sysName, ...manAddr]) {
      const parts = r.oid.split('.').slice(-2);
      if (parts.length === 2) keys.add(parts.join('.'));
    }

    const neighbors: LldpNeighbor[] = [];
    for (const key of keys) {
      const [remIdx, localNum] = key.split('.');
      const localPortId = portId.get(localNum!);
      if (!localPortId) continue; // remote entry without a local port → ignore
      const remoteChassisId = findValue(chassis, key) ?? '';
      const remotePortId = findValue(rPort, key) ?? '';
      const remotePortDescr = findValue(rPortDescr, key) ?? '';
      const remoteSysName = findValue(sysName, key) ?? '';
      const remoteSysDescr = findValue(sysDescr, key) ?? '';
      const remoteManAddr = findManAddr(manAddr, key);
      if (!remoteChassisId && !remoteManAddr && !remoteSysName) continue; // empty record
      neighbors.push({
        localPortId,
        localPortDescr: portDescr.get(localNum!) ?? '',
        remoteChassisId,
        remotePortId,
        remotePortDescr,
        remoteSysName,
        remoteSysDescr,
        remoteManAddr,
      });
    }
    return neighbors;
  } catch (err) {
    logger.debug({ ip, err: (err as Error).message }, 'lldp discovery failed');
    return [];
  } finally {
    close();
  }
}

/**
 * Discover the forwarding database (MAC table) of a switch/bridge.
 * Returns MAC → port/interface records.
 */
export async function discoverBridgeFdb(ip: string, opts: SnmpOptions): Promise<BridgeFdbEntry[]> {
  const handle = await createSnmpSession(ip, opts);
  if (!handle) return [];
  const { session, close } = handle;
  const timeout = opts.timeoutMs ?? 4000;
  try {
    const results = await Promise.allSettled([
      walkTable(session, OID_DOT1D_TP_FDB_MAC, timeout),
      walkTable(session, OID_DOT1D_TP_FDB_PORT, timeout),
      walkTable(session, OID_DOT1D_BASE_PORT_IFINDEX, timeout),
      walkTable(session, OID_IF_NAME, timeout),
    ]);
    const macRows = fulfilled(results[0]) ?? [];
    const portRows = fulfilled(results[1]) ?? [];
    const ifIndexRows = fulfilled(results[2]) ?? [];
    const ifNames = fulfilled(results[3]) ?? [];
    const ifIndex = new Map<string, number>();
    for (const r of ifIndexRows) {
      const port = lastIndex(r.oid);
      if (port) ifIndex.set(port, Number(r.value) || 0);
    }
    const ifName = new Map<string, string>();
    for (const r of ifNames) {
      const idx = lastIndex(r.oid);
      if (idx) ifName.set(idx, r.value);
    }
    const byKey = new Map<string, BridgeFdbEntry>();
    for (const r of macRows) {
      const key = indexKey(r.oid); // <mac>.<port>
      if (!key) continue;
      const mac = normalizeMacValue(key);
      if (!mac) continue;
      const existing = byKey.get(mac);
      byKey.set(mac, {
        mac,
        port: existing?.port ?? 0,
        ifIndex: existing?.ifIndex ?? 0,
        ifName: existing?.ifName ?? '',
      });
    }
    for (const r of portRows) {
      const key = indexKey(r.oid);
      const mac = key ? normalizeMacValue(key) : null;
      if (!mac) continue;
      const port = Number(r.value) || 0;
      const idx = ifIndex.get(String(port)) ?? 0;
      const existing = byKey.get(mac);
      byKey.set(mac, {
        mac,
        port,
        ifIndex: idx,
        ifName: (idx && ifName.get(String(idx))) || '',
      });
    }
    return [...byKey.values()].filter((e) => e.port > 0);
  } catch (err) {
    logger.debug({ ip, err: (err as Error).message }, 'bridge fdb discovery failed');
    return [];
  } finally {
    close();
  }
}

/** Read ifIndex → ifName mapping for a device (used to label link interfaces). */
export async function readInterfaceNames(ip: string, opts: SnmpOptions): Promise<Map<string, string>> {
  const handle = await createSnmpSession(ip, opts);
  if (!handle) return new Map();
  const { session, close } = handle;
  try {
    const rows = await walkTable(session, OID_IF_NAME, opts.timeoutMs ?? 4000);
    const map = new Map<string, string>();
    for (const r of rows) {
      const idx = lastIndex(r.oid);
      if (idx) map.set(idx, r.value);
    }
    return map;
  } catch {
    return new Map();
  } finally {
    close();
  }
}

/**
 * Match LLDP neighbor records against the device inventory and produce
 * link candidates (both directions merged into one record).
 */
export function matchLldpLinks(
  neighborsByIp: Map<string, LldpNeighbor[]>,
  inventory: InventoryDevice[],
): LinkCandidate[] {
  const byMac = new Map<string, InventoryDevice>();
  const byIp = new Map<string, InventoryDevice>();
  const byHostname = new Map<string, InventoryDevice>();
  for (const d of inventory) {
    if (d.mac) byMac.set(d.mac.toLowerCase().replace(/[^a-f0-9]/g, ''), d);
    if (d.ip) byIp.set(d.ip, d);
    if (d.hostname) byHostname.set(d.hostname.toLowerCase(), d);
    if (d.name) byHostname.set(d.name.toLowerCase(), d);
  }

  const candidates: LinkCandidate[] = [];
  const seen = new Set<string>();
  for (const [sourceIp, neighbors] of neighborsByIp) {
    const source = byIp.get(sourceIp);
    if (!source) continue;
    for (const n of neighbors) {
      const remote = matchRemote(n, byMac, byIp, byHostname);
      if (!remote) continue;
      const key = [sourceIp, source.mac, remote.ip].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const confidence = lldpConfidence(n);
      candidates.push({
        sourceIp: source.ip,
        sourceInterface: n.localPortDescr || n.localPortId || '',
        targetIp: remote.ip,
        targetInterface: n.remotePortDescr || n.remotePortId || '',
        speedMbps: null,
        kind: 'lldp',
        confidence,
      });
    }
  }
  return candidates;
}

/**
 * Match switch MAC tables (FDB) against the device inventory.
 * A device whose MAC appears in a switch's FDB is directly connected to it
 * (single-hop); confidence reflects the strength of the MAC match.
 */
export function matchMacLinks(
  fdbBySwitchIp: Map<string, BridgeFdbEntry[]>,
  inventory: InventoryDevice[],
): LinkCandidate[] {
  const byMac = new Map<string, InventoryDevice>();
  for (const d of inventory) {
    if (d.mac) byMac.set(d.mac.toLowerCase().replace(/[^a-f0-9]/g, ''), d);
  }
  const candidates: LinkCandidate[] = [];
  const seen = new Set<string>();
  for (const [switchIp, entries] of fdbBySwitchIp) {
    const sw = byIpOf(inventory, switchIp);
    if (!sw) continue;
    for (const e of entries) {
      const device = byMac.get(e.mac);
      if (!device || device.ip === sw.ip) continue;
      const key = [sw.ip, device.ip].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        sourceIp: sw.ip,
        sourceInterface: e.ifName || `port ${e.port}`,
        targetIp: device.ip,
        targetInterface: '',
        speedMbps: null,
        kind: 'snmp',
        confidence: 0.6, // FDB proves adjacency, but not which side is the switch
      });
    }
  }
  return candidates;
}

function byIpOf(inventory: InventoryDevice[], ip: string): InventoryDevice | undefined {
  return inventory.find((d) => d.ip === ip);
}

function matchRemote(
  n: LldpNeighbor,
  byMac: Map<string, InventoryDevice>,
  byIp: Map<string, InventoryDevice>,
  byHostname: Map<string, InventoryDevice>,
): InventoryDevice | undefined {
  if (n.remoteManAddr && byIp.has(n.remoteManAddr)) return byIp.get(n.remoteManAddr);
  const chassis = n.remoteChassisId.toLowerCase().replace(/[^a-f0-9]/g, '');
  if (chassis.length >= 12) {
    const byChassis = byMac.get(chassis) ?? byMac.get(chassis.slice(-12));
    if (byChassis) return byChassis;
  }
  const name = n.remoteSysName.trim().toLowerCase();
  if (name && byHostname.has(name)) return byHostname.get(name);
  return undefined;
}

function lldpConfidence(n: LldpNeighbor): number {
  let hits = 0;
  let total = 0;
  if (n.remoteManAddr) { total++; hits++; }
  if (n.remoteChassisId) { total++; hits++; }
  if (n.remoteSysName) { total++; hits++; }
  return total === 0 ? 0 : hits / total;
}

/** Index rows by the local port number suffix (last OID element). */
function indexByLocalPort(rows: Array<{ oid: string; value: string }>): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of rows) {
    const port = lastIndex(r.oid);
    if (port) map.set(port, r.value);
  }
  return map;
}

function findValue(rows: Array<{ oid: string; value: string }>, key: string): string | undefined {
  for (const r of rows) {
    const parts = r.oid.split('.').slice(-2);
    if (parts.join('.') === key) return r.value;
  }
  return undefined;
}

function findManAddr(rows: Array<{ oid: string; value: string }>, key: string): string {
  // lldpRemManAddrTable index: lldpRemManAddrTableIndex . lldpRemTimeMark . lldpRemLocalPortNum . lldpRemIndex . lldpRemManAddr
  const [, remIdx, localNum] = key.split('.');
  for (const r of rows) {
    const parts = r.oid.split('.');
    const tail = parts.slice(-3).join('.');
    if (tail === `${localNum}.${remIdx}`) {
      const val = r.value.toLowerCase();
      if (/^\d+(\.\d+){3}$/.test(val)) return val;
    }
  }
  return '';
}

/** Extract the last numeric element of an OID. */
function lastIndex(oid: string): string | undefined {
  const parts = oid.split('.');
  return parts[parts.length - 1];
}

/** Extract the table key from a FDB row OID (….<mac>.<port>). */
function indexKey(oid: string): string {
  const parts = oid.split('.');
  return parts.slice(-2).join('.');
}

/** Convert a MAC-encoded table key to a normalized 12-hex MAC. */
function normalizeMacValue(key: string): string {
  const [macPart] = key.split('.');
  if (!macPart) return '';
  const hex = macPart
    .split('.')
    .map((o) => Number(o).toString(16).padStart(2, '0'))
    .join('');
  return /^[a-f0-9]{12}$/.test(hex) ? hex : '';
}

function fulfilled<T>(result: PromiseSettledResult<T> | undefined): T | undefined {
  return result && result.status === 'fulfilled' ? result.value : undefined;
}
