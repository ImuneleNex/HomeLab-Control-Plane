import { logger } from '../logger.js';
import {
  OID_LLDP_LOCAL_DESCR,
  OID_LLDP_LOCAL_PORT,
  OID_LLDP_REM_CHASSIS,
  OID_LLDP_REM_MANADDR,
  OID_LLDP_REM_PORT,
  OID_LLDP_REM_PORT_DESCR,
  OID_LLDP_REM_SYSDESCR,
  OID_LLDP_REM_SYSNAME,
  lastIndex,
} from './links.oids.js';
import { fulfilled, getSnmpSessionFactory, walkTable } from './links.snmp.js';
import type { LldpNeighbor, SnmpOptions } from './links.types.js';

/**
 * LLDP-MIB (IEEE 802.1AB) neighbor discovery. Split out of links.ts.
 *
 * Discovery never fabricates links: only records backed by actual SNMP data
 * are emitted.
 */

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

/**
 * Discover LLDP neighbors of one device. Returns raw neighbor records.
 * Never throws — network errors produce [].
 */
export async function discoverLldpNeighbors(ip: string, opts: SnmpOptions): Promise<LldpNeighbor[]> {
  const handle = await getSnmpSessionFactory()(ip, opts);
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
