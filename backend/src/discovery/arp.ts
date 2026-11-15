import type { Executor } from './executor.js';

/**
 * ARP table discovery. Uses the OS `arp`/`ip` binaries and parses their
 * output into (ip, mac) pairs.
 *
 *  Windows: arp -a  →  "  192.168.1.1          xx-xx-xx-xx-xx-xx     dynamic"
 *  Linux:   ip neigh →  "192.168.1.1 dev eth0 lladdr xx:xx:xx:xx:xx:xx REACHABLE"
 */
export class ArpTable {
  constructor(private executor: Executor) {}

  async read(): Promise<Array<{ ip: string; mac: string }>> {
    const isWin = process.platform === 'win32';
    if (isWin) {
      const { stdout } = await this.executor.run('arp', ['-a']);
      return parseWindowsArp(stdout);
    }
    const { stdout } = await this.executor.run('ip', ['neigh']);
    if (stdout) return parseIpNeigh(stdout);
    const arp = await this.executor.run('arp', ['-n']);
    return parseLinuxArp(arp.stdout);
  }
}

export function parseWindowsArp(output: string): Array<{ ip: string; mac: string }> {
  const entries: Array<{ ip: string; mac: string }> = [];
  const re = /(\d{1,3}(?:\.\d{1,3}){3})\s+([\da-f-]{17})/gi;
  for (const m of output.matchAll(re)) {
    const ip = m[1]!;
    const macRaw = m[2]!;
    const mac = macRaw.split('-').join(':').toLowerCase();
    if (/^[0-9a-f:]{17}$/.test(mac) && !isIgnoredMac(mac) && !isMulticastIp(ip)) {
      entries.push({ ip, mac });
    }
  }
  return entries;
}

/** Broadcast / multicast MACs (01:00:5e, ff:ff:ff:ff:ff:ff, zero) are noise. */
function isIgnoredMac(mac: string): boolean {
  return (
    mac === '00:00:00:00:00:00' ||
    mac === 'ff:ff:ff:ff:ff:ff' ||
    mac.startsWith('01:00:5e') ||
    mac.startsWith('33:33:')
  );
}

function isMulticastIp(ip: string): boolean {
  const first = Number(ip.split('.')[0]);
  return first >= 224 && first <= 239;
}

export function parseIpNeigh(output: string): Array<{ ip: string; mac: string }> {
  const entries: Array<{ ip: string; mac: string }> = [];
  const re = /(\d{1,3}(?:\.\d{1,3}){3})\s+.*lladdr\s+([0-9a-f:]{17})/gi;
  for (const m of output.matchAll(re)) {
    const ip = m[1]!;
    const mac = m[2]!.toLowerCase();
    if (!/^00:00:00:00:00:00$/.test(mac)) entries.push({ ip, mac });
  }
  return entries;
}

export function parseLinuxArp(output: string): Array<{ ip: string; mac: string }> {
  const entries: Array<{ ip: string; mac: string }> = [];
  const re = /\((\d{1,3}(?:\.\d{1,3}){3}\)\s+at\s+([0-9a-f:]{17})|(\d{1,3}(?:\.\d{1,3}){3})\s+\w+\s+([0-9a-f:]{17}))/gi;
  for (const m of output.matchAll(re)) {
    const ip = (m[1] ?? m[3])?.replace('(', '').replace(')', '') ?? '';
    const mac = (m[2] ?? m[4])?.toLowerCase() ?? '';
    if (ip && mac && !/^00:00:00:00:00:00$/.test(mac)) entries.push({ ip, mac });
  }
  return entries;
}
