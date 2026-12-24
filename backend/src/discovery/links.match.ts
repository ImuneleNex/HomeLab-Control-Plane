import type {
  BridgeFdbEntry,
  InventoryDevice,
  LinkCandidate,
  LldpNeighbor,
} from './links.types.js';

/**
 * Inventory matching: turn raw LLDP neighbor records and switch FDB entries
 * into link candidates against the known device inventory. Split out of
 * links.ts.
 */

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
