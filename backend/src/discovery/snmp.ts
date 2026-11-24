import { logger } from '../logger.js';
import { isBlockedTarget } from '../security/ssrf.js';

export interface SnmpFacts {
  sysName: string;
  sysDescr: string;
  sysObjectID: string;
  sysUpTime: number | null;
  vendor: string;
}

/**
 * SNMP v2c/v3 probing. Uses the pure-JS `net-snmp` library.
 * v3 auth is optional; community-based v2c is the default.
 */
export interface SnmpOptions {
  enabled: boolean;
  community?: string;
  v3?: {
    user: string;
    authKey?: string;
    privKey?: string;
  };
  timeoutMs?: number;
}

export class SnmpProbe {
  constructor(private opts: SnmpOptions) {}

  get enabled(): boolean {
    return this.opts.enabled;
  }

  async probe(ip: string): Promise<SnmpFacts | null> {
    if (!this.opts.enabled) return null;
    // SSRF guard (P1.4): loopback / link-local / metadata targets are never
    // probed, even though private ranges are a product feature.
    const guard = isBlockedTarget(ip);
    if (guard.blocked) {
      logger.warn({ ip, reason: guard.reason }, 'blocked snmp probe target');
      return null;
    }
    try {
      const snmp = await import('net-snmp');
      const session = this.createSession(snmp, ip) as unknown as {
        get(oids: string[], cb: (err: unknown, vars?: Array<{ value: unknown }>) => void): void;
        close(): void;
      };
      const results = await Promise.allSettled([
        getOid(session, '1.3.6.1.2.1.1.5.0'), // sysName
        getOid(session, '1.3.6.1.2.1.1.1.0'), // sysDescr
        getOid(session, '1.3.6.1.2.1.1.3.0'), // sysUpTime (ticks)
        getOid(session, '1.3.6.1.2.1.1.2.0'), // sysObjectID
      ]);
      session.close();
      const [name, desc, up, oid] = results.map((r) => (r.status === 'fulfilled' ? r.value : undefined));
      if (!name && !desc && !up && !oid) return null;
      return {
        sysName: name ? String(name) : '',
        sysDescr: desc ? String(desc) : '',
        sysObjectID: oid ? String(oid) : '',
        sysUpTime: up ? Number(up) : null,
        vendor: extractVendor(desc ? String(desc) : ''),
      };
    } catch (err) {
      logger.debug({ ip, err: (err as Error).message }, 'snmp probe failed');
      return null;
    }
  }

  private createSession(snmp: typeof import('net-snmp'), ip: string): unknown {
    const timeout = this.opts.timeoutMs ?? 2500;
    const community = this.opts.community ?? 'public';
    if (this.opts.v3?.user) {
      const { user, authKey, privKey } = this.opts.v3;
      return snmp.createV3Session(ip, user, {
        authProtocol: authKey ? snmp.AuthProtocol.sha : undefined,
        authKey: authKey ?? '',
        privProtocol: privKey ? snmp.PrivProtocol.aes : undefined,
        privKey: privKey ?? '',
        timeouts: [timeout],
      });
    }
    return snmp.createSession(ip, community, {
      timeout,
      retries: 0,
    });
  }
}

function getOid(session: unknown, oid: string): Promise<unknown> {
  return new Promise((resolve) => {
    (session as {
      get(oids: string[], cb: (err: unknown, vars?: Array<{ value: unknown }>) => void): void;
    }).get([oid], (err, vars) => {
      if (err) return resolve(undefined);
      resolve(vars?.[0]?.value);
    });
  });
}

function extractVendor(descr: string): string {
  const lower = descr.toLowerCase();
  for (const vendor of [
    'cisco', 'ubiquiti', 'mikrotik', 'zyxel', 'synology', 'qnap', 'netgear',
    'dell', 'hp', 'hewlett', 'hpe', 'aruba', 'juniper', 'huawei', 'tp-link',
  ]) {
    if (lower.includes(vendor)) return vendor === 'hewlett' ? 'Hewlett Packard' : capitalize(vendor);
  }
  return '';
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
