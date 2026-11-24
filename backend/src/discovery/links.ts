import { logger } from '../logger.js';
import { isBlockedTarget } from '../security/ssrf.js';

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
const OID_DOT1Q_TP_FDB_MAC = '1.3.6.1.2.1.17.7.1.2.2.1.1'; // dot1qTpFdbAddress (VLAN-aware switches)
const OID_DOT1Q_TP_FDB_PORT = '1.3.6.1.2.1.17.7.1.2.2.1.2'; // dot1qTpFdbPort

/** IF-MIB OIDs. */
const OID_IF_NAME = '1.3.6.1.2.1.31.1.1.1.1'; // ifName
const OID_IF_HIGH_SPEED = '1.3.6.1.2.1.31.1.1.1.15'; // ifHighSpeed (Mbps)
const OID_IF_TYPE = '1.3.6.1.2.1.2.2.1.3'; // ifType
const OID_IF_SPEED = '1.3.6.1.2.1.2.2.1.5'; // ifSpeed (bps)
const OID_IF_PHYS_ADDR = '1.3.6.1.2.1.2.2.1.6'; // ifPhysAddress
const OID_IF_OPER_STATUS = '1.3.6.1.2.1.2.2.1.8'; // ifOperStatus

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

/** Create an SNMP v2c/v3 session (mirrors SnmpProbe session creation). */
export async function createSnmpSession(
  ip: string,
  opts: SnmpOptions,
): Promise<{ session: SnmpSessionLike; close(): void } | null> {
  if (!opts.enabled) return null;
  // SSRF guard (P1.4): never open an SNMP session to loopback / link-local /
  // metadata endpoints, even though private ranges are a product feature.
  const guard = isBlockedTarget(ip);
  if (guard.blocked) {
    logger.warn({ ip, reason: guard.reason }, 'blocked snmp session target');
    return null;
  }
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

export type SnmpSessionFactory = typeof createSnmpSession;

// Test seam: the discovery functions normally open real net-snmp sessions,
// but tests can swap in a fake factory that returns a scripted session.
let sessionFactory: SnmpSessionFactory = createSnmpSession;
export function setSnmpSessionFactory(factory: SnmpSessionFactory): void {
  sessionFactory = factory;
}
export function resetSnmpSessionFactory(): void {
  sessionFactory = createSnmpSession;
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
  const handle = await sessionFactory(ip, opts);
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
    return parseLldpNeighbors(localPorts, localDescr, chassis, rPort, rPortDescr, sysName, sysDescr, manAddr);
  } catch (err) {
    logger.debug({ ip, err: (err as Error).message }, 'lldp discovery failed');
    return [];
  } finally {
    close();
  }
}

/**
 * Pure LLDP row parser. Remote rows are keyed by the full LLDP remote-table
 * index `lldpRemTimeMark.lldpRemLocalPortNum.lldpRemIndex` (the last three
 * OID elements). Local ports are keyed by `lldpLocPortNum` (the last element).
 * `lldpRemManAddr` is matched by the same 3-element prefix and its address is
 * decoded from the OID suffix (subtype 1 → 4 octets IPv4, subtype 2 → 16
 * octets IPv6), falling back to parsing the row value.
 */
export function parseLldpNeighbors(
  localPorts: Array<{ oid: string; value: string }>,
  localDescr: Array<{ oid: string; value: string }>,
  chassis: Array<{ oid: string; value: string }>,
  rPort: Array<{ oid: string; value: string }>,
  rPortDescr: Array<{ oid: string; value: string }>,
  sysName: Array<{ oid: string; value: string }>,
  sysDescr: Array<{ oid: string; value: string }>,
  manAddr: Array<{ oid: string; value: string }>,
): LldpNeighbor[] {
  const portId = indexByLocalPort(localPorts);
  const portDescr = indexByLocalPort(localDescr);

  // Remote table index: lldpRemTimeMark . lldpRemLocalPortNum . lldpRemIndex.
  // manAddr rows are deliberately NOT part of the key set — they carry extra
  // suffix elements (addrSubtype.addr) and would create phantom neighbors.
  const keys = new Set<string>();
  for (const r of [...chassis, ...rPort, ...rPortDescr, ...sysName, ...sysDescr]) {
    const key = lldpRemKey(r.oid);
    if (key) keys.add(key);
  }

  const neighbors: LldpNeighbor[] = [];
  for (const key of keys) {
    const parts = key.split('.');
    const localNum = parts[1];
    if (!localNum) continue;
    const localPortId = portId.get(localNum);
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
      localPortDescr: portDescr.get(localNum) ?? '',
      remoteChassisId,
      remotePortId,
      remotePortDescr,
      remoteSysName,
      remoteSysDescr,
      remoteManAddr,
    });
  }
  return neighbors;
}

/**
 * Discover the forwarding database (MAC table) of a switch/bridge.
 * Returns MAC → port/interface records.
 */
export async function discoverBridgeFdb(ip: string, opts: SnmpOptions): Promise<BridgeFdbEntry[]> {
  const handle = await sessionFactory(ip, opts);
  if (!handle) return [];
  const { session, close } = handle;
  const timeout = opts.timeoutMs ?? 4000;
  try {
    const results = await Promise.allSettled([
      walkTable(session, OID_DOT1D_TP_FDB_MAC, timeout),
      walkTable(session, OID_DOT1D_TP_FDB_PORT, timeout),
      // VLAN-aware switches often expose the MAC table only through dot1qTpFdbTable.
      walkTable(session, OID_DOT1Q_TP_FDB_MAC, timeout),
      walkTable(session, OID_DOT1Q_TP_FDB_PORT, timeout),
      walkTable(session, OID_DOT1D_BASE_PORT_IFINDEX, timeout),
      walkTable(session, OID_IF_NAME, timeout),
    ]);
    const macRows = fulfilled(results[0]) ?? [];
    const portRows = fulfilled(results[1]) ?? [];
    const dot1qMacRows = fulfilled(results[2]) ?? [];
    const dot1qPortRows = fulfilled(results[3]) ?? [];
    const ifIndexRows = fulfilled(results[4]) ?? [];
    const ifNames = fulfilled(results[5]) ?? [];
    return parseBridgeFdb(
      [...macRows, ...dot1qMacRows],
      [...portRows, ...dot1qPortRows],
      ifIndexRows,
      ifNames,
    );
  } catch (err) {
    logger.debug({ ip, err: (err as Error).message }, 'bridge fdb discovery failed');
    return [];
  } finally {
    close();
  }
}

/**
 * Pure FDB parser. Both dot1dTpFdb* and dot1qTpFdb* rows carry the MAC as the
 * last six OID elements (dot1q adds a vlanId prefix before it), so the key is
 * always the trailing 6 octets.
 */
export function parseBridgeFdb(
  macRows: Array<{ oid: string; value: string }>,
  portRows: Array<{ oid: string; value: string }>,
  ifIndexRows: Array<{ oid: string; value: string }>,
  ifNames: Array<{ oid: string; value: string }>,
): BridgeFdbEntry[] {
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
    const mac = normalizeMac(r.oid);
    if (!mac) continue;
    byKey.set(mac, { mac, port: 0, ifIndex: 0, ifName: '' });
  }
  for (const r of portRows) {
    const mac = normalizeMac(r.oid);
    if (!mac) continue;
    const port = Number(r.value) || 0;
    const idx = ifIndex.get(String(port)) ?? 0;
    const existing = byKey.get(mac);
    byKey.set(mac, {
      mac,
      port,
      ifIndex: idx,
      ifName: (idx && ifName.get(String(idx))) || existing?.ifName || '',
    });
  }
  return [...byKey.values()].filter((e) => e.port > 0);
}

/** Read ifIndex → ifName mapping for a device (used to label link interfaces). */
export async function readInterfaceNames(ip: string, opts: SnmpOptions): Promise<Map<string, string>> {
  const list = await readInterfaces(ip, opts);
  const map = new Map<string, string>();
  for (const i of list) map.set(String(i.ifIndex), i.name);
  return map;
}

/**
 * Read the full interface table (name, type, speed, MAC, oper status) for a
 * device. Speeds prefer ifHighSpeed (Mbps) and fall back to ifSpeed (bps).
 */
export async function readInterfaces(ip: string, opts: SnmpOptions): Promise<DiscoveredInterface[]> {
  const handle = await sessionFactory(ip, opts);
  if (!handle) return [];
  const { session, close } = handle;
  const timeout = opts.timeoutMs ?? 4000;
  try {
    const results = await Promise.allSettled([
      walkTable(session, OID_IF_NAME, timeout),
      walkTable(session, OID_IF_TYPE, timeout),
      walkTable(session, OID_IF_SPEED, timeout),
      walkTable(session, OID_IF_HIGH_SPEED, timeout),
      walkTable(session, OID_IF_PHYS_ADDR, timeout),
      walkTable(session, OID_IF_OPER_STATUS, timeout),
    ]);
    const names = fulfilled(results[0]) ?? [];
    const types = fulfilled(results[1]) ?? [];
    const speeds = fulfilled(results[2]) ?? [];
    const highSpeeds = fulfilled(results[3]) ?? [];
    const phys = fulfilled(results[4]) ?? [];
    const oper = fulfilled(results[5]) ?? [];
    const idxName = new Map<number, string>();
    const idxType = new Map<number, string>();
    const idxSpeed = new Map<number, number>();
    const idxMac = new Map<number, string>();
    const idxStatus = new Map<number, 'up' | 'down' | 'unknown'>();
    for (const r of names) { const i = Number(lastIndex(r.oid)); if (i) idxName.set(i, r.value); }
    for (const r of types) { const i = Number(lastIndex(r.oid)); if (i) idxType.set(i, r.value); }
    for (const r of speeds) {
      const i = Number(lastIndex(r.oid));
      const bps = Number(r.value) || 0;
      if (i && bps > 0) idxSpeed.set(i, Math.round(bps / 1_000_000)); // ifSpeed is in bps
    }
    for (const r of highSpeeds) {
      const i = Number(lastIndex(r.oid));
      const mbps = Number(r.value) || 0;
      if (i && mbps > 0 && !idxSpeed.has(i)) idxSpeed.set(i, mbps); // ifHighSpeed is already Mbps
    }
    for (const r of phys) { const i = Number(lastIndex(r.oid)); if (i) idxMac.set(i, r.value); }
    for (const r of oper) {
      const i = Number(lastIndex(r.oid));
      const v = String(r.value ?? '');
      if (i) idxStatus.set(i, v === '1' ? 'up' : v === '2' ? 'down' : 'unknown');
    }
    const indexes = new Set<number>([...idxName.keys(), ...idxSpeed.keys(), ...idxStatus.keys()]);
    const out: DiscoveredInterface[] = [];
    for (const i of indexes) {
      out.push({
        ifIndex: i,
        name: idxName.get(i) ?? `if${i}`,
        ifType: idxType.get(i) ?? '',
        speedMbps: idxSpeed.get(i) ?? null,
        mac: idxMac.get(i) ?? '',
        status: idxStatus.get(i) ?? 'unknown',
      });
    }
    return out.sort((a, b) => a.ifIndex - b.ifIndex);
  } catch {
    return [];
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

// ---------- OID parsing helpers ----------

/** Extract the last numeric element of an OID. */
function lastIndex(oid: string): string | undefined {
  const parts = oid.split('.');
  return parts[parts.length - 1];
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

/** Remote-table key: lldpRemTimeMark.lldpRemLocalPortNum.lldpRemIndex (last 3 elements). */
function lldpRemKey(oid: string): string | undefined {
  const parts = oid.split('.');
  if (parts.length < 3) return undefined;
  return parts.slice(-3).join('.');
}

function findValue(rows: Array<{ oid: string; value: string }>, key: string): string | undefined {
  for (const r of rows) {
    if (lldpRemKey(r.oid) === key) return r.value;
  }
  return undefined;
}

function findManAddr(rows: Array<{ oid: string; value: string }>, key: string): string {
  // lldpRemManAddrTable index: timeMark.localPortNum.remIndex.addrSubtype.addr
  // The address suffix is variable-length: 4 octets for IPv4 (subtype 1),
  // 16 octets for IPv6 (subtype 2). The neighbor key (timeMark.localPortNum.
  // remIndex) sits right before the subtype, so its position depends on the
  // subtype: len-8..len-6 for IPv4, len-20..len-18 for IPv6.
  for (const r of rows) {
    const parts = r.oid.split('.');
    const len = parts.length;
    if (len >= 9) {
      const key4 = parts.slice(len - 8, len - 5).join('.');
      if (key4 === key && parts[len - 5] === '1') {
        const addr = decodeIpv4FromOid(parts.slice(len - 4));
        if (addr) return addr;
      }
    }
    if (len >= 21) {
      const key6 = parts.slice(len - 20, len - 17).join('.');
      if (key6 === key && parts[len - 17] === '2') {
        const addr = decodeIpv6FromOid(parts.slice(len - 16));
        if (addr) return addr;
      }
    }
    const fromValue = decodeManAddrValue(r.value);
    if (fromValue) return fromValue;
  }
  return '';
}

/** Decode 4 octet sub-identifiers as an IPv4 address. */
function decodeIpv4FromOid(octets: string[]): string {
  if (octets.length !== 4) return '';
  const nums = octets.map(Number);
  if (nums.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
    return nums.join('.');
  }
  return '';
}

/** Decode 16 octet sub-identifiers as a compressed lowercase IPv6 address. */
function decodeIpv6FromOid(octets: string[]): string {
  if (octets.length !== 16) return '';
  const hex = octets
    .map(Number)
    .map((o) => (Number.isInteger(o) && o >= 0 && o <= 255 ? o.toString(16).padStart(2, '0') : ''))
    .join('');
  if (/^[a-f0-9]{32}$/.test(hex)) return formatIpv6Hex(hex);
  return '';
}

/** Decode the lldpRemManAddr from the row value (net-snmp formats vary). */
function decodeManAddrValue(value: string): string {
  const v = value.trim().toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) {
    const octets = v.split('.').map(Number);
    if (octets.every((o) => o >= 0 && o <= 255)) return v;
  }
  if (/^[a-f0-9]{8}$/.test(v)) {
    // 8 hex chars = 4 bytes IPv4.
    const octets = [0, 2, 4, 6].map((i) => parseInt(v.slice(i, i + 2), 16));
    if (octets.every((o) => o >= 0 && o <= 255)) return octets.join('.');
  }
  if (/^[a-f0-9]{32}$/.test(v)) return formatIpv6Hex(v);
  return '';
}

/** Format 32 hex chars as a compressed lowercase IPv6 address. */
function formatIpv6Hex(hex: string): string {
  const raw: string[] = [];
  for (let i = 0; i < 32; i += 4) raw.push(hex.slice(i, i + 4));
  // Drop leading zeros inside each group ("0001" → "1").
  const groups = raw.map((g) => g.replace(/^0+/, '') || '0');
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < groups.length; ) {
    if (groups[i] !== '0') { i++; continue; }
    let j = i;
    while (j < groups.length && groups[j] === '0') j++;
    const len = j - i;
    if (len > bestLen) { bestLen = len; bestStart = i; }
    i = j;
  }
  if (bestLen < 2) return groups.join(':');
  const before = groups.slice(0, bestStart).join(':');
  const after = groups.slice(bestStart + bestLen).join(':');
  if (before && after) return `${before}::${after}`;
  if (before) return `${before}::`;
  if (after) return `::${after}`;
  return '::';
}

/** Extract the 6-octet MAC from a FDB row OID (last 6 elements). */
function normalizeMac(oid: string): string {
  const parts = oid.split('.');
  if (parts.length < 6) return '';
  const hex = parts
    .slice(-6)
    .map(Number)
    .map((o) => (Number.isInteger(o) && o >= 0 && o <= 255 ? o.toString(16).padStart(2, '0') : ''))
    .join('');
  return /^[a-f0-9]{12}$/.test(hex) ? hex : '';
}

function fulfilled<T>(result: PromiseSettledResult<T> | undefined): T | undefined {
  return result && result.status === 'fulfilled' ? result.value : undefined;
}
