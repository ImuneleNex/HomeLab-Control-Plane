import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { chunkArr } from '../../utils/arrays.js';
import type { EventsService } from '../events/events.service.js';
import {
  discoverLldpNeighbors,
  discoverBridgeFdb,
  matchLldpLinks,
  matchMacLinks,
  readInterfaces,
  type LinkCandidate,
  type LldpNeighbor,
  type BridgeFdbEntry,
  type DiscoveredInterface,
  type SnmpOptions,
} from '../../discovery/links.js';
import { logger } from '../../logger.js';

/**
 * SNMP-based physical link discovery (LLDP + Bridge MIB) and the persistence
 * of discovered links/interfaces. Extracted from topology.service.ts.
 *
 * Discovery never fabricates links: only records backed by actual SNMP data
 * are emitted, and every candidate carries a confidence level and the kind
 * of evidence that produced it ('lldp' | 'snmp').
 */

/** Bounded worker concurrency for the SNMP probe fan-out. */
const PROBE_CONCURRENCY = 8;

export interface LinkDiscoveryResult {
  created: number;
  candidates: LinkCandidate[];
}

/**
 * Discover physical links from SNMP-capable devices (LLDP + Bridge MIB).
 * Returns the number of edges created/updated. Requires `snmp` options.
 *
 * `syncFromDevices` is called first so every device has a topology node —
 * otherwise the candidate→edge step has nothing to attach to.
 */
export async function runLinkDiscovery(
  db: Db,
  events: EventsService,
  syncFromDevices: () => Promise<unknown>,
  snmp: SnmpOptions,
): Promise<LinkDiscoveryResult> {
  await syncFromDevices();
  const devices = await db.query<{
    id: number; ip: string; mac: string; hostname: string; name: string;
  }>('SELECT id, ip, mac, hostname, name FROM devices WHERE ip != ? AND ip != ?', ['', '0.0.0.0']);
  const inventory = devices.map((d) => ({
    ip: d.ip,
    mac: d.mac,
    hostname: d.hostname,
    name: d.name,
  }));
  const ips = devices.map((d) => d.ip);

  // LLDP neighbors, FDB and the interface table for every candidate host
  // (bounded concurrency). Interfaces are read in the same pass so they can
  // be persisted to topology_interfaces and enrich edge speeds (P2-6).
  const { neighborsByIp, fdbByIp, interfacesByIp } = await collectSnmpData(ips, snmp);

  const lldpCandidates = matchLldpLinks(neighborsByIp, inventory);
  const macCandidates = matchMacLinks(fdbByIp, inventory);
  const candidates = mergeCandidates([...lldpCandidates, ...macCandidates]);

  // Fill speedMbps from the source device's interface table (ifSpeed/
  // ifHighSpeed already normalized by readInterfaces).
  enrichCandidatesWithSpeeds(candidates, neighborsByIp, fdbByIp, interfacesByIp);

  // Persist discovered interfaces (idempotent per node_id + name).
  await upsertDiscoveredInterfaces(db, interfacesByIp);

  const created = await upsertDiscoveredEdges(db, candidates);
  if (candidates.length > 0) {
    await events.emit({
      type: 'topology.link.discovered',
      severity: 'info',
      sourceType: 'topology',
      sourceId: 'discovery',
      message: `Автоматическое обнаружение связей: найдено ${candidates.length}`,
      data: { lldp: lldpCandidates.length, mac: macCandidates.length, total: candidates.length },
    });
  }
  logger.info({ lldp: lldpCandidates.length, mac: macCandidates.length }, 'link discovery finished');
  return { created, candidates };
}

/** Probe every candidate host for LLDP neighbors, FDB entries and interfaces. */
async function collectSnmpData(
  ips: string[],
  snmp: SnmpOptions,
): Promise<{
  neighborsByIp: Map<string, LldpNeighbor[]>;
  fdbByIp: Map<string, BridgeFdbEntry[]>;
  interfacesByIp: Map<string, DiscoveredInterface[]>;
}> {
  const neighborsByIp = new Map<string, LldpNeighbor[]>();
  const fdbByIp = new Map<string, BridgeFdbEntry[]>();
  const interfacesByIp = new Map<string, DiscoveredInterface[]>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(PROBE_CONCURRENCY, ips.length || 1) }, async () => {
    while (cursor < ips.length) {
      const ip = ips[cursor++]!;
      const [lldp, fdb, ifaces] = await Promise.allSettled([
        discoverLldpNeighbors(ip, snmp),
        discoverBridgeFdb(ip, snmp),
        readInterfaces(ip, snmp),
      ]);
      if (lldp.status === 'fulfilled' && lldp.value.length > 0) neighborsByIp.set(ip, lldp.value);
      if (fdb.status === 'fulfilled' && fdb.value.length > 0) fdbByIp.set(ip, fdb.value);
      if (ifaces.status === 'fulfilled' && ifaces.value.length > 0) interfacesByIp.set(ip, ifaces.value);
    }
  });
  await Promise.all(workers);
  return { neighborsByIp, fdbByIp, interfacesByIp };
}

function mergeCandidates(candidates: LinkCandidate[]): LinkCandidate[] {
  const byKey = new Map<string, LinkCandidate>();
  for (const c of candidates) {
    const key = [c.sourceIp, c.targetIp].sort().join('|');
    const existing = byKey.get(key);
    if (!existing || c.confidence > existing.confidence) byKey.set(key, c);
  }
  return [...byKey.values()];
}

/**
 * Fill candidate.speedMbps from the local interface table (P2-6).
 * LLDP: match the local interface by lldpLocalPortId/Descr; FDB: match the
 * FDB port number against the interface table (port → ifName is ambiguous, so
 * prefer an exact ifIndex match when available, else the first interface whose
 * name contains the port name).
 */
function enrichCandidatesWithSpeeds(
  candidates: LinkCandidate[],
  neighborsByIp: Map<string, LldpNeighbor[]>,
  fdbByIp: Map<string, BridgeFdbEntry[]>,
  interfacesByIp: Map<string, DiscoveredInterface[]>,
): void {
  const speedByIface = (ip: string, iface: string): number | null => {
    if (!iface) return null;
    const ifaces = interfacesByIp.get(ip);
    if (!ifaces) return null;
    const exact = ifaces.find((i) => i.name === iface || `if${i.ifIndex}` === iface || String(i.ifIndex) === iface);
    if (exact) return exact.speedMbps;
    const partial = ifaces.find((i) => iface.toLowerCase().includes(i.name.toLowerCase()));
    return partial?.speedMbps ?? null;
  };

  for (const c of candidates) {
    if (c.speedMbps !== null) continue;
    if (c.kind === 'lldp') {
      // The display interface is the localPortDescr; the actual interface
      // name in IF-MIB usually matches localPortId — resolve it first.
      let iface = c.sourceInterface;
      const neighbors = neighborsByIp.get(c.sourceIp);
      if (neighbors) {
        const n = neighbors.find(
          (x) => x.localPortDescr === c.sourceInterface || x.localPortId === c.sourceInterface,
        );
        if (n && n.localPortId) iface = n.localPortId;
      }
      c.speedMbps = speedByIface(c.sourceIp, iface);
    } else {
      // FDB candidate: source interface is "port N" or an ifName — try it.
      c.speedMbps = speedByIface(c.sourceIp, c.sourceInterface);
    }
  }
}

/** Order-independent key for an undirected edge pair (P3.1 edge batching). */
function edgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** Upsert discovered link candidates as edges (idempotent by node pair). */
async function upsertDiscoveredEdges(db: Db, candidates: LinkCandidate[]): Promise<number> {
  // P0-3: map by device IP (via the devices table), never by Number(ip).
  // NOTE: the alias is `node_id` (lowercase) — PostgreSQL folds unquoted
  // identifiers, so a camelCase alias would come back as lowercase and the
  // map would silently fill with NaN, dropping every candidate on Postgres.
  const rows = await db.query<{ node_id: number; ip: string }>(
    `SELECT tn.id AS node_id, d.ip AS ip
     FROM topology_nodes tn
     JOIN devices d ON d.id = tn.device_id
     WHERE tn.device_id IS NOT NULL AND d.ip != ''`,
  );
  const byIp = new Map<string, number>();
  for (const r of rows) if (r.ip) byIp.set(r.ip, Number(r.node_id));
  const now = nowIso();

  // Resolve candidates to concrete node pairs, dropping unknown/self links.
  // Duplicate pairs keep the LAST candidate's data (the old sequential loop
  // inserted once and then updated — net effect: last writer wins).
  const pairs = new Map<string, { src: number; tgt: number; c: LinkCandidate }>();
  for (const c of candidates) {
    const srcId = c.sourceIp ? byIp.get(c.sourceIp) : undefined;
    const tgtId = c.targetIp ? byIp.get(c.targetIp) : undefined;
    if (!srcId || !tgtId || srcId === tgtId) continue;
    pairs.set(edgeKey(srcId, tgtId), { src: srcId, tgt: tgtId, c });
  }
  if (pairs.size === 0) return 0;

  // P3.1: load every existing edge among the involved nodes with ONE query
  // (previously a SELECT per candidate).
  const involved = [...new Set([...pairs.values()].flatMap((p) => [p.src, p.tgt]))];
  const edgeIdByKey = new Map<string, number>();
  for (const ids of chunkArr(involved, 500)) {
    const edgeRows = await db.query<{ id: number; source_node_id: number; target_node_id: number }>(
      `SELECT id, source_node_id, target_node_id FROM topology_edges
       WHERE source_node_id IN (${ids.map(() => '?').join(',')}) OR target_node_id IN (${ids.map(() => '?').join(',')})`,
      [...ids, ...ids],
    );
    for (const r of edgeRows) {
      const k = edgeKey(Number(r.source_node_id), Number(r.target_node_id));
      if (!edgeIdByKey.has(k)) edgeIdByKey.set(k, Number(r.id));
    }
  }

  let created = 0;
  const toInsert: Array<{ src: number; tgt: number; c: LinkCandidate }> = [];
  for (const { src, tgt, c } of pairs.values()) {
    const edgeId = edgeIdByKey.get(edgeKey(src, tgt));
    if (edgeId !== undefined) {
      await db.execute(
        `UPDATE topology_edges SET
           kind = ?, source_interface = ?, target_interface = ?,
           speed_mbps = ?, confidence = ?, updated_at = ? WHERE id = ?`,
        [c.kind, c.sourceInterface, c.targetInterface, c.speedMbps ?? null, c.confidence, now, edgeId],
      );
      continue;
    }
    toInsert.push({ src, tgt, c });
  }
  // P3.1: one multi-row INSERT per chunk for the new edges.
  for (const chunk of chunkArr(toInsert, 200)) {
    const params: unknown[] = [];
    for (const p of chunk) {
      params.push(p.src, p.tgt, '', p.c.kind, p.c.sourceInterface, p.c.targetInterface, p.c.speedMbps ?? null, p.c.confidence, now, now);
    }
    await db.execute(
      `INSERT INTO topology_edges
         (source_node_id, target_node_id, label, kind, source_interface, target_interface,
          speed_mbps, link_type, confidence, created_at, updated_at)
       VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, 'physical', ?, ?, ?)").join(', ')}`,
      params,
    );
    created += chunk.length;
  }
  return created;
}

/**
 * Persist discovered interfaces per device node, idempotent on
 * (node_id, name) — the unique index from migration 003 backs the upsert.
 */
async function upsertDiscoveredInterfaces(
  db: Db,
  interfacesByIp: Map<string, DiscoveredInterface[]>,
): Promise<void> {
  const nodes = await db.query<{ id: number; device_id: number | null }>(
    'SELECT id, device_id FROM topology_nodes WHERE device_id IS NOT NULL',
  );
  const nodeByIp = new Map<string, number>();
  // Resolve node → device ip in one query instead of per node.
  const deviceRows = await db.query<{ id: number; ip: string }>(
    'SELECT id, ip FROM devices WHERE ip != ?',
    [''],
  );
  const ipByDevice = new Map(deviceRows.map((d) => [Number(d.id), d.ip]));
  for (const n of nodes) {
    const ip = n.device_id !== null ? ipByDevice.get(Number(n.device_id)) : undefined;
    if (ip) nodeByIp.set(ip, Number(n.id));
  }
  if (nodeByIp.size === 0) return;

  const now = nowIso();
  // P3.1: one multi-row upsert per chunk instead of one statement per
  // interface. The ON CONFLICT clause is dialect-specific (EXCLUDED vs
  // excluded); only the VALUES tuples change between statements.
  const cols = `(node_id, name, mac, ip, speed_mbps, status, vlan_id, if_type, created_at, updated_at)`;
  const tuple = `(?, ?, ?, '', ?, ?, NULL, ?, ?, ?)`;
  const onConflict =
    db.dialect === 'postgres'
      ? `ON CONFLICT (node_id, name) DO UPDATE SET
           mac = EXCLUDED.mac, speed_mbps = EXCLUDED.speed_mbps, status = EXCLUDED.status,
           if_type = EXCLUDED.if_type, updated_at = EXCLUDED.updated_at`
      : `ON CONFLICT (node_id, name) DO UPDATE SET
           mac = excluded.mac, speed_mbps = excluded.speed_mbps, status = excluded.status,
           if_type = excluded.if_type, updated_at = excluded.updated_at`;
  for (const [ip, ifaces] of interfacesByIp) {
    const nodeId = nodeByIp.get(ip);
    if (!nodeId) continue;
    const named = ifaces.filter((i) => i.name);
    for (const chunk of chunkArr(named, 200)) {
      const params: unknown[] = [];
      for (const i of chunk) {
        params.push(nodeId, i.name, i.mac ?? '', i.speedMbps ?? null, i.status, i.ifType ?? 'ethernet', now, now);
      }
      await db.execute(
        `INSERT INTO topology_interfaces ${cols} VALUES ${chunk.map(() => tuple).join(', ')} ${onConflict}`,
        params,
      );
    }
  }
}
