import { describe, expect, it } from 'vitest';
import { parseWindowsArp, parseIpNeigh } from '../../src/discovery/arp.js';

describe('ARP parsers', () => {
  it('parses Windows arp -a output', () => {
    const out = `
Interface: 192.168.1.10 --- 0x4
  Internet Address      Physical Address      Type
  192.168.1.1           b8-27-eb-00-11-22     dynamic
  192.168.1.20          dc-a6-32-aa-bb-cc     dynamic
  224.0.0.22           01-00-5e-00-00-16     static
`;
    const entries = parseWindowsArp(out);
    expect(entries).toEqual([
      { ip: '192.168.1.1', mac: 'b8:27:eb:00:11:22' },
      { ip: '192.168.1.20', mac: 'dc:a6:32:aa:bb:cc' },
    ]);
  });

  it('parses Linux ip neigh output', () => {
    const out = `
192.168.1.1 dev eth0 lladdr b8:27:eb:00:11:22 REACHABLE
192.168.1.20 dev eth0 lladdr dc:a6:32:aa:bb:cc STALE
fe80::1 dev eth0 lladdr 33:33:00:00:00:01 router
`;
    const entries = parseIpNeigh(out);
    expect(entries).toEqual([
      { ip: '192.168.1.1', mac: 'b8:27:eb:00:11:22' },
      { ip: '192.168.1.20', mac: 'dc:a6:32:aa:bb:cc' },
    ]);
  });
});
