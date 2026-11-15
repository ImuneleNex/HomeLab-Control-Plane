import { describe, expect, it } from 'vitest';
import { expandCidr, intToIp, ipToInt } from '../../src/discovery/ping.js';

describe('CIDR expansion', () => {
  it('expands a /30 to two usable hosts', () => {
    const hosts = expandCidr('192.168.1.0/30');
    expect(hosts).toEqual(['192.168.1.1', '192.168.1.2']);
  });

  it('expands /24 to 254 hosts', () => {
    const hosts = expandCidr('10.0.0.0/24');
    expect(hosts).toHaveLength(254);
    expect(hosts[0]).toBe('10.0.0.1');
    expect(hosts[hosts.length - 1]).toBe('10.0.0.254');
  });

  it('rejects invalid input', () => {
    expect(() => expandCidr('nope')).toThrow();
    expect(() => expandCidr('192.168.1.0/31')).toThrow();
    expect(() => expandCidr('192.168.1.0/7')).toThrow();
  });

  it('round-trips ip <-> int', () => {
    expect(ipToInt([192, 168, 1, 1])).toBe(3232235777);
    expect(intToIp(3232235777)).toBe('192.168.1.1');
  });
});
