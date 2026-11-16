import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';
import { NetworkScanner } from '../../src/discovery/scanner.js';
import type { Executor } from '../../src/discovery/executor.js';

/**
 * Fake executor: simulates `ping` plus the ARP table in both formats the
 * scanner may read — `arp -a` (Windows) and `ip neigh` (Linux). The CI
 * runner is Ubuntu, so without the `ip` handler the Linux branch would
 * throw and the scanner's best-effort ARP fallback would silently return
 * empty MACs. The scanner never spawns real binaries in these tests.
 */
const fakeExecutor: Executor = {
  async run(cmd: string, args: string[]) {
    if (cmd === 'ping') {
      const ip = args[args.length - 1]!;
      return { stdout: `Reply from ${ip}: bytes=32 time=1ms TTL=64`, stderr: '', code: 0 };
    }
    if (cmd === 'ip') {
      return {
        stdout: [
          '10.0.0.1 dev eth0 lladdr b8:27:eb:00:00:01 REACHABLE',
          '10.0.0.2 dev eth0 lladdr dc:a6:32:00:00:02 STALE',
        ].join('\n'),
        stderr: '',
        code: 0,
      };
    }
    if (cmd === 'arp') {
      return {
        stdout: [
          'Interface: 10.0.0.1 --- 0x5',
          '  Internet Address      Physical Address      Type',
          '  10.0.0.1           b8-27-eb-00-00-01     dynamic',
          '  10.0.0.2           dc-a6-32-00-00-02     dynamic',
        ].join('\n'),
        stderr: '',
        code: 0,
      };
    }
    throw new Error(`unexpected command: ${cmd}`);
  },
};

describe('network discovery (service level, fake executor)', () => {
  it('scans a /30 subnet and enriches devices', async () => {
    const scanner = new NetworkScanner({ executor: fakeExecutor });
    const devices = await scanner.scanSubnet('10.0.0.0/30', { timeoutMs: 200, concurrency: 10 });

    expect(devices).toHaveLength(2);
    for (const d of devices) {
      expect(d.status).toBe('online');
      expect(d.mac).toMatch(/^[0-9a-f:]{17}$/);
      expect(d.ip).toMatch(/^10\.0\.0\.[12]$/);
    }
    // Vendor resolved from the MAC OUI table.
    expect(devices[0]?.vendor).toBe('Raspberry Pi');
    expect(devices[0]?.deviceType).toBe('server');
  });

  it('merges results across multiple subnets', async () => {
    const scanner = new NetworkScanner({ executor: fakeExecutor });
    const devices = await scanner.scanSubnets(['10.0.0.0/30', '10.0.1.0/30'], {
      timeoutMs: 200,
      concurrency: 10,
    });
    expect(devices).toHaveLength(4);
  });

  it('reports capabilities', async () => {
    const scanner = new NetworkScanner({ executor: fakeExecutor });
    const caps = scanner.capabilities();
    expect(caps.ping).toBe(true);
    expect(caps.arp).toBe(true);
    expect(caps.reverseDns).toBe(true);
  });
});

describe('discovery API', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  it('exposes capabilities through the API', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/discovery/capabilities',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { ping: boolean; arp: boolean };
    expect(body.ping).toBe(true);
    expect(body.arp).toBe(true);
  });

  it('lists discovery runs (initially empty)', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/discovery/runs',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as { runs: unknown[] }).runs).toEqual([]);
  });

  it('validates scan subnets', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/discovery/scan',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { subnets: ['not-a-cidr'] },
    });
    expect(res.statusCode).toBe(400);
  });
});
