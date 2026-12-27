import type { Executor } from './executor.js';
import { logger } from '../logger.js';

/** One sweep result row (sidecar JSON and system-ping paths share this shape). */
export interface SweepResult {
  reachable: boolean;
  latencyMs: number | null;
}

/**
 * Parse `homelab-scan --json` output into an ip → result map. Throws on
 * anything malformed so the caller can fall back to the system-ping path.
 */
export function parseScanOutput(
  stdout: string,
): Map<string, SweepResult> {
  const data = JSON.parse(stdout) as { results?: unknown };
  if (!data || !Array.isArray(data.results)) {
    throw new Error('scan output: missing results[]');
  }
  const out = new Map<string, SweepResult>();
  for (const row of data.results as Array<Record<string, unknown>>) {
    const ip = typeof row?.ip === 'string' ? row.ip : null;
    if (!ip) continue;
    const reachable = row.reachable === true;
    const latencyMs =
      typeof row.latencyMs === 'number' && Number.isFinite(row.latencyMs) ? row.latencyMs : null;
    out.set(ip, { reachable, latencyMs });
  }
  return out;
}

/**
 * ICMP reachability via the OS `ping` binary, or — when a `scanBinary`
 * (homelab-scan, see rust/scan) is configured — via a single sidecar process
 * that raw-ICMP-probes the whole list at once. The sidecar path is an
 * accelerator only: any failure (missing binary, non-zero exit, malformed
 * output, timeout) falls back to the per-host system-ping sweep.
 *
 * Cross-platform system ping:
 *  - Windows:  ping -n 1 -w <timeout> <ip>
 *  - Linux:    ping -c 1 -W <timeout> <ip>
 */
export class PingProbe {
  private isWin = process.platform === 'win32';

  constructor(
    private executor: Executor,
    private scanBinary: string = '',
  ) {}

  /** Returns latency in ms and whether the host is reachable. */
  async probe(ip: string, timeoutMs: number): Promise<{ reachable: boolean; latencyMs: number | null }> {
    const args = this.isWin
      ? ['-n', '1', '-w', String(timeoutMs), ip]
      : ['-c', '1', '-W', String(Math.max(1, Math.round(timeoutMs / 1000))), '-n', ip];
    const start = Date.now();
    const { stdout, code } = await this.executor.run('ping', args);
    const elapsed = Date.now() - start;
    if (this.isWin) {
      const reachable = stdout.includes('TTL=') || stdout.includes('time<') || (code === 0 && /Reply from/.test(stdout));
      const m = /time[=<](\d+(?:\.\d+)?)ms/.exec(stdout);
      const latency = m ? Number(m[1]) : reachable ? elapsed : null;
      return { reachable, latencyMs: latency };
    }
    const reachable = code === 0 || /ttl=\d+/i.test(stdout) || /1 packets received/.test(stdout);
    const m = /time=([\d.]+)\s*ms/.exec(stdout);
    const latency = m ? Number(m[1]) : reachable ? elapsed : null;
    return { reachable, latencyMs: latency };
  }

  /** Ping a list of IPs with limited concurrency. */
  async sweep(
    ips: string[],
    opts: { timeoutMs: number; concurrency: number },
  ): Promise<Map<string, SweepResult>> {
    // Sidecar accelerator (SCAN_BINARY): one process for the whole sweep
    // instead of one `ping` spawn per host. Failures degrade to the loop below.
    if (this.scanBinary && ips.length > 0) {
      try {
        return await this.sidecarSweep(ips, opts);
      } catch (err) {
        logger.warn(
          { err: (err as Error).message, bin: this.scanBinary },
          'scan sidecar failed — falling back to system ping',
        );
      }
    }
    const results = new Map<string, SweepResult>();
    let idx = 0;
    const workers = Math.max(1, Math.min(opts.concurrency, ips.length || 1));
    const runWorker = async () => {
      while (idx < ips.length) {
        const ip = ips[idx++]!;
        try {
          const r = await this.probe(ip, opts.timeoutMs);
          results.set(ip, r);
        } catch (err) {
          logger.warn({ ip, err: (err as Error).message }, 'ping probe failed');
          results.set(ip, { reachable: false, latencyMs: null });
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, runWorker));
    return results;
  }

  /** Run the scan sidecar over the IP list and normalise its JSON output. */
  private async sidecarSweep(
    ips: string[],
    opts: { timeoutMs: number; concurrency: number },
  ): Promise<Map<string, SweepResult>> {
    // Overall budget: per-host timeout × expected waves + slack, clamped so a
    // huge sweep cannot outlive the request handler forever.
    const waves = ips.length / Math.max(1, opts.concurrency);
    const timeoutMs = Math.min(
      120_000,
      Math.max(15_000, Math.round(opts.timeoutMs * 2 + waves * opts.timeoutMs * 3 + 5_000)),
    );
    const res = await this.executor.run(
      this.scanBinary,
      [
        '--ips',
        ips.join(','),
        '--timeout-ms',
        String(opts.timeoutMs),
        '--concurrency',
        String(opts.concurrency),
        '--json',
      ],
      timeoutMs,
    );
    if (res.code !== 0) {
      throw new Error(`sidecar exited ${res.code}: ${res.stderr.slice(0, 200)}`);
    }
    const byIp = parseScanOutput(res.stdout);
    // Every requested ip gets an entry — a host the sidecar omitted counts as
    // unreachable, matching the system-ping loop's guarantee.
    const results = new Map<string, SweepResult>();
    for (const ip of ips) {
      results.set(ip, byIp.get(ip) ?? { reachable: false, latencyMs: null });
    }
    return results;
  }
}

/** Expand a CIDR (IPv4) into a host list (network & broadcast excluded). */
export function expandCidr(cidr: string): string[] {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) throw new Error(`invalid CIDR: ${cidr}`);
  const [, a, b, c, d, prefixStr] = m;
  const prefix = Number(prefixStr);
  // P2.23: a /8 would expand to ~16.7M hosts (memory + a ping per host) —
  // one scan could take down the box. The floor is /16 (~65K hosts), which is
  // still generous for a home lab; watchdog/config-sourced subnets hit this
  // guard too, since every scan path funnels through expandCidr.
  if (prefix < 16 || prefix > 30) {
    throw new Error(`unsupported prefix /${prefix} (supported /16–/30)`);
  }
  const shift = 32 - prefix;
  const base = ipToInt([Number(a), Number(b), Number(c), Number(d)]);
  const masked = (base >> shift) << shift;
  const count = 2 ** shift;
  const hosts: string[] = [];
  for (let i = 1; i < count - 1; i++) {
    hosts.push(intToIp(masked + i));
  }
  return hosts;
}

export function ipToInt(octets: [number, number, number, number]): number {
  return ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
}

export function intToIp(int: number): string {
  return `${(int >>> 24) & 255}.${(int >>> 16) & 255}.${(int >>> 8) & 255}.${int & 255}`;
}
