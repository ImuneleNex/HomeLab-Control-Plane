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
    const caps = await scanner.capabilities();
    expect(caps.ping).toBe(true);
    expect(caps.arp).toBe(true);
    expect(caps.reverseDns).toBe(true);
  });

  it('probes ping availability through the executor (P2.20)', async () => {
    // A fake that simulates a missing binary: spawn fails → code null.
    const noPing: Executor = {
      async run() {
        return { stdout: '', stderr: '', code: null };
      },
    };
    const scanner = new NetworkScanner({ executor: noPing });
    const caps = await scanner.capabilities();
    expect(caps.ping).toBe(false);
  });

  it('limits concurrent SNMP enrichment probes (P2.22)', async () => {
    let active = 0;
    let maxActive = 0;
    const probe = {
      enabled: true,
      async probe(ip: string) {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 15));
        active--;
        return { sysName: `host-${ip}`, sysDescr: '', sysObjectID: '', sysUpTime: null, vendor: '' };
      },
    };
    const scanner = new NetworkScanner({ executor: fakeExecutor, snmpProbe: probe });
    // /29 → 6 hosts, all "reachable" via the fake executor; cap probes at 2.
    const devices = await scanner.scanSubnet('10.0.0.0/29', {
      timeoutMs: 200,
      concurrency: 10,
      snmp: true,
      snmpConcurrency: 2,
    });
    expect(devices).toHaveLength(6);
    expect(maxActive).toBeLessThanOrEqual(2);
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

  it('upserts discovered devices: INSERT branch + subnet backfill', async () => {
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');
    const events = new EventsService(t.db, t.bus);
    const svc = new DevicesService(t.db, events);
    const discovered = [
      {
        ip: '10.9.9.1',
        mac: 'aa:bb:cc:dd:ee:01',
        hostname: 'sw-core',
        vendor: 'Cisco',
        deviceType: 'switch',
        os: 'IOS',
        status: 'online',
        latencyMs: 1,
        model: 'Catalyst 2960',
        typeSource: 'snmp',
        typeConfidence: 0.9,
        metadata: { uptime: 12345 },
      } as const,
    ];

    const created = await svc.upsertDiscovered(discovered, null);
    expect(created).toBe(1);

    // The INSERT branch writes a full row: discovered source, unmanaged,
    // unmonitored, with a derived /24 subnet.
    const row = await t.db.queryOne<{
      ip: string; source: string; is_managed: number; is_monitored: number;
      subnet: string; device_type: string; type_source: string; type_confidence: number;
    }>('SELECT ip, source, is_managed, is_monitored, subnet, device_type, type_source, type_confidence FROM devices WHERE ip = ?', ['10.9.9.1']);
    expect(row).toMatchObject({
      ip: '10.9.9.1',
      source: 'discovered',
      is_managed: 0,
      is_monitored: 0,
      subnet: '10.9.9.0/24',
      device_type: 'switch',
      type_source: 'snmp',
      type_confidence: 0.9,
    });
  });

  it('upserts discovered devices: UPDATE branch does not create duplicates', async () => {
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');
    const events = new EventsService(t.db, t.bus);
    const svc = new DevicesService(t.db, events);
    const device = {
      ip: '10.9.10.1',
      mac: 'aa:bb:cc:dd:ee:02',
      hostname: 'nas-02',
      vendor: 'Synology',
      deviceType: 'nas',
      os: 'DSM',
      status: 'online',
      latencyMs: 2,
      metadata: {},
    } as const;

    // First scan creates the device…
    expect(await svc.upsertDiscovered([device], null)).toBe(1);
    // …second scan with the same IP updates in place (0 created, 1 row).
    const again = await svc.upsertDiscovered([{ ...device, status: 'offline' }], null);
    expect(again).toBe(0);
    const rows = await t.db.query<{ id: number }>(
      'SELECT id FROM devices WHERE ip = ?',
      ['10.9.10.1'],
    );
    expect(rows).toHaveLength(1);
    const row = await t.db.queryOne<{ status: string }>('SELECT status FROM devices WHERE ip = ?', ['10.9.10.1']);
    expect(row?.status).toBe('offline');
  });
});
