import type { Executor } from './executor.js';
import { SystemExecutor, platformPingCommand } from './executor.js';
import { PingProbe, expandCidr } from './ping.js';
import { ArpTable } from './arp.js';
import { reverseLookupMany } from './dns.js';
import { SnmpProbe, type SnmpFacts, type SnmpOptions } from './snmp.js';
import { classifyDevice } from './classify.js';
import { inferOs } from './inference.js';
import { lookupVendor } from './oui.js';
import type { DiscoveredDevice, ScanCapabilities, ScanOptions } from './types.js';
import { logger } from '../logger.js';

/** Structural SnmpProbe shape — allows injecting a fake probe in tests (P2.22). */
export interface SnmpProbeLike {
  readonly enabled: boolean;
  probe(ip: string): Promise<SnmpFacts | null>;
}

export interface DiscoveryDeps {
  executor?: Executor;
  snmp?: SnmpOptions;
  /** override for tests */
  platform?: NodeJS.Platform;
  /** P2.22: inject a probe (tests measure SNMP concurrency without net-snmp). */
  snmpProbe?: SnmpProbeLike;
  /** Optional path to the homelab-scan sidecar (SCAN_BINARY config); empty = system ping. */
  scanBinary?: string;
}

export class NetworkScanner {
  private executor: Executor;
  private ping: PingProbe;
  private arp: ArpTable;
  private snmp: SnmpProbeLike;

  constructor(deps: DiscoveryDeps = {}) {
    this.executor = deps.executor ?? new SystemExecutor();
    this.ping = new PingProbe(this.executor, deps.scanBinary ?? '');
    this.arp = new ArpTable(this.executor);
    this.snmp = deps.snmpProbe ?? new SnmpProbe(deps.snmp ?? { enabled: false });
  }

  /**
   * P2.20: ping availability is probed for real (through the injected
   * executor, so tests stay hermetic) instead of being hardcoded `true`.
   */
  async capabilities(): Promise<ScanCapabilities> {
    const ping = (await this.executor.run(platformPingCommand(), [])).code !== null;
    return {
      ping,
      arp: true,
      reverseDns: true,
      snmp: this.snmp.enabled,
      // P2.21: LLDP is walked by the backend itself (LLDP-MIB over SNMP in
      // links.ts + topology link discovery) — not provided by a remote agent.
      lldp: this.snmp.enabled,
      platform: process.platform,
    };
  }

  /** Scan one CIDR subnet. */
  async scanSubnet(cidr: string, opts: ScanOptions): Promise<DiscoveredDevice[]> {
    const ips = expandCidr(cidr);
    logger.info({ cidr, hosts: ips.length }, 'starting subnet scan');

    // 1. Ping sweep
    const pingResults = await this.ping.sweep(ips, {
      timeoutMs: opts.timeoutMs,
      concurrency: opts.concurrency,
    });
    const alive = [...pingResults.entries()]
      .filter(([, r]) => r.reachable)
      .map(([ip]) => ip);

    // 2. ARP table (fills MACs quickly)
    const arpEntries = await this.arp.read().catch((err) => {
      logger.warn({ err: (err as Error).message }, 'arp read failed');
      return [];
    });
    const macByIp = new Map(arpEntries.map((e) => [e.ip, e.mac]));

    // 3. Reverse DNS for alive hosts
    const hostnames = await reverseLookupMany(alive, opts.concurrency);

    // 4. Optional SNMP enrichment — bounded concurrency (P2.22): an unbounded
    // Promise.all over every alive host could spawn hundreds of sessions.
    const snmpFacts = new Map<string, SnmpFacts>();
    if (opts.snmp && this.snmp.enabled) {
      await mapLimit(alive, opts.snmpConcurrency ?? 8, async (ip) => {
        const facts = await this.snmp.probe(ip);
        if (facts) snmpFacts.set(ip, facts);
      });
    }

    // Build device records
    const devices: DiscoveredDevice[] = [];
    for (const ip of alive) {
      const mac = macByIp.get(ip) ?? '';
      const snmp = snmpFacts.get(ip);
      const hostname = hostnames.get(ip) ?? snmp?.sysName ?? '';
      const vendor = mac ? lookupVendor(mac) : snmp?.vendor ?? '';
      const classification = classifyDevice({
        vendor,
        hostname,
        sysDescr: snmp?.sysDescr,
        sysObjectID: snmp?.sysObjectID,
      });
      devices.push({
        ip,
        mac,
        hostname,
        vendor: classification.vendor || vendor,
        deviceType: classification.deviceType,
        os: classification.os || inferOs(vendor, hostname),
        status: 'online',
        latencyMs: pingResults.get(ip)?.latencyMs ?? null,
        model: classification.model,
        typeSource: classification.typeSource,
        typeConfidence: classification.confidence,
        metadata: {
          snmp: snmp ?? undefined,
          scanCidr: cidr,
        },
      });
    }
    return devices;
  }

  /** Scan multiple subnets sequentially and merge by IP. */
  async scanSubnets(cidrs: string[], opts: ScanOptions): Promise<DiscoveredDevice[]> {
    const merged = new Map<string, DiscoveredDevice>();
    for (const cidr of cidrs) {
      const found = await this.scanSubnet(cidr, opts);
      for (const d of found) {
        const existing = merged.get(d.ip);
        if (existing) {
          merged.set(d.ip, { ...existing, ...d, mac: existing.mac || d.mac });
        } else {
          merged.set(d.ip, d);
        }
      }
    }
    return [...merged.values()];
  }
}

/**
 * P2.22: run `fn` over `items` with at most `limit` concurrent invocations,
 * preserving order in the result array. Workers pull from a shared index.
 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export { lookupVendor, inferOs, classifyDevice };
