import type { Executor } from './executor.js';
import { SystemExecutor } from './executor.js';
import { PingProbe, expandCidr } from './ping.js';
import { ArpTable } from './arp.js';
import { reverseLookupMany } from './dns.js';
import { SnmpProbe, type SnmpOptions } from './snmp.js';
import { classifyDevice } from './classify.js';
import { inferOs } from './inference.js';
import { lookupVendor } from './oui.js';
import type { DiscoveredDevice, ScanCapabilities, ScanOptions } from './types.js';
import { logger } from '../logger.js';

export interface DiscoveryDeps {
  executor?: Executor;
  snmp?: SnmpOptions;
  /** override for tests */
  platform?: NodeJS.Platform;
}

export class NetworkScanner {
  private executor: Executor;
  private ping: PingProbe;
  private arp: ArpTable;
  private snmp: SnmpProbe;

  constructor(deps: DiscoveryDeps = {}) {
    this.executor = deps.executor ?? new SystemExecutor();
    this.ping = new PingProbe(this.executor);
    this.arp = new ArpTable(this.executor);
    this.snmp = new SnmpProbe(deps.snmp ?? { enabled: false });
  }

  capabilities(): ScanCapabilities {
    return {
      ping: true,
      arp: true,
      reverseDns: true,
      snmp: this.snmp.enabled,
      lldp: false, // provided by the remote agent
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

    // 4. Optional SNMP enrichment
    const snmpFacts = new Map<string, Awaited<ReturnType<SnmpProbe['probe']>>>();
    if (opts.snmp && this.snmp.enabled) {
      await Promise.all(
        alive.map(async (ip) => {
          const facts = await this.snmp.probe(ip);
          if (facts) snmpFacts.set(ip, facts);
        }),
      );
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

export { lookupVendor, inferOs, classifyDevice };
