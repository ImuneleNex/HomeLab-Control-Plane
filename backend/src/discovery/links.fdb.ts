import { logger } from '../logger.js';
import {
  OID_DOT1D_BASE_PORT_IFINDEX,
  OID_DOT1D_TP_FDB_MAC,
  OID_DOT1D_TP_FDB_PORT,
  OID_DOT1Q_TP_FDB_MAC,
  OID_DOT1Q_TP_FDB_PORT,
  OID_IF_HIGH_SPEED,
  OID_IF_NAME,
  OID_IF_OPER_STATUS,
  OID_IF_PHYS_ADDR,
  OID_IF_SPEED,
  OID_IF_TYPE,
  lastIndex,
} from './links.oids.js';
import { fulfilled, getSnmpSessionFactory, walkTable } from './links.snmp.js';
import type { BridgeFdbEntry, DiscoveredInterface, SnmpOptions } from './links.types.js';

/**
 * BRIDGE-MIB / Q-BRIDGE-MIB forwarding-database and IF-MIB interface-table
 * discovery. Split out of links.ts.
 */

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

/**
 * Discover the forwarding database (MAC table) of a switch/bridge.
 * Returns MAC → port/interface records.
 */
export async function discoverBridgeFdb(ip: string, opts: SnmpOptions): Promise<BridgeFdbEntry[]> {
  const handle = await getSnmpSessionFactory()(ip, opts);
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
  const handle = await getSnmpSessionFactory()(ip, opts);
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
