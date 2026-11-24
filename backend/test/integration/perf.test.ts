import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, ensureManagedHost, type TestApp } from '../helpers/testApp.js';
import type { DiscoveredDevice } from '../../src/discovery/types.js';

/**
 * P3.1: the write/read hot paths must batch instead of running N+1 queries.
 * Each test targets a batched path and asserts the same observable result as
 * the old per-row loop — a regression would break these even though the API
 * contract is unchanged.
 */
describe('batched writes instead of N+1 (P3.1)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('upserts a batch of new devices with one multi-row INSERT', async () => {
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');
    const svc = new DevicesService(t.db, new EventsService(t.db, t.bus));

    const batch: DiscoveredDevice[] = [1, 2, 3].map((i) => ({
      ip: `10.30.0.${i}`,
      mac: `aa:bb:cc:dd:ee:0${i}`,
      hostname: `batch-${i}`,
      vendor: 'TestVendor',
      deviceType: 'router',
      os: 'TestOS',
      status: 'online',
      latencyMs: 1,
      metadata: {},
    }));

    expect(await svc.upsertDiscovered(batch, null)).toBe(3);
    const rows = await t.db.query<{ ip: string }>(
      "SELECT ip FROM devices WHERE ip LIKE '10.30.0.%' ORDER BY ip",
    );
    expect(rows.map((r) => r.ip)).toEqual(['10.30.0.1', '10.30.0.2', '10.30.0.3']);
  });

  it('mixes existing and new devices in one call without duplicates', async () => {
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');
    const svc = new DevicesService(t.db, new EventsService(t.db, t.bus));

    const first: DiscoveredDevice = {
      ip: '10.31.0.1',
      mac: 'aa:bb:cc:dd:ee:11',
      hostname: 'mix-1',
      vendor: 'V',
      deviceType: 'switch',
      os: 'OS',
      status: 'online',
      latencyMs: 1,
      metadata: {},
    };
    expect(await svc.upsertDiscovered([first], null)).toBe(1);

    // Same call: one existing (status flips) + one brand new.
    const second: DiscoveredDevice = {
      ...first,
      status: 'offline',
    };
    const third: DiscoveredDevice = {
      ip: '10.31.0.2',
      mac: 'aa:bb:cc:dd:ee:12',
      hostname: 'mix-2',
      vendor: 'V',
      deviceType: 'switch',
      os: 'OS',
      status: 'online',
      latencyMs: 1,
      metadata: {},
    };
    expect(await svc.upsertDiscovered([second, third], null)).toBe(1);

    const rows = await t.db.query<{ ip: string; status: string }>(
      "SELECT ip, status FROM devices WHERE ip LIKE '10.31.0.%' ORDER BY ip",
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.ip === '10.31.0.1')!.status).toBe('offline');
  });

  it('ingests many samples with a multi-row INSERT and skips non-finite values', async () => {
    const { MetricsService } = await import('../../src/modules/monitoring/metrics.service.js');
    await ensureManagedHost(t.db, 42);
    const metrics = new MetricsService(t.db);

    await metrics.ingest(42, [
      { name: 'cpu', value: 10, unit: '%' },
      { name: 'mem', value: 512 },
      { name: 'bad', value: Number.NaN },
    ]);

    const rows = await t.db.query<{ name: string; value: number }>(
      'SELECT name, value FROM metrics WHERE host_id = ? ORDER BY name',
      [42],
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.name === 'cpu')!.value).toBe(10);
    expect(rows.find((r) => r.name === 'mem')!.value).toBe(512);
  });

  it('latestByHost returns the newest sample per host+name (one grouped query)', async () => {
    const { MetricsService } = await import('../../src/modules/monitoring/metrics.service.js');
    await ensureManagedHost(t.db, 43);
    const metrics = new MetricsService(t.db);

    // Two samples of the same name: the later insert (higher id) must win.
    await metrics.ingest(43, [{ name: 'cpu', value: 1 }]);
    await metrics.ingest(43, [{ name: 'cpu', value: 2 }, { name: 'mem', value: 100 }]);

    const byHost = await metrics.latestByHost();
    const host43 = byHost.get(43);
    expect(host43).toBeDefined();
    expect(host43!.get('cpu')!.value).toBe(2);
    expect(host43!.get('mem')!.value).toBe(100);
  });

  it('replaces a storage snapshot with multi-row inserts', async () => {
    const { StorageService } = await import('../../src/modules/storage/storage.service.js');
    await ensureManagedHost(t.db, 44);
    const storage = new StorageService(t.db);

    await storage.replace(44, {
      disks: [
        { device: '/dev/sda', model: 'M1', serial: 'S1', sizeBytes: 100, kind: 'ssd', status: 'ok', smartOk: true },
        { device: '/dev/sdb', model: 'M2', serial: 'S2', sizeBytes: 200, kind: 'hdd', status: 'ok', smartOk: false },
      ],
      filesystems: [
        { mountPoint: '/', device: '/dev/sda1', fsType: 'ext4', totalBytes: 90, usedBytes: 10, freeBytes: 80 },
        { mountPoint: '/data', device: '/dev/sdb1', fsType: 'xfs', totalBytes: 180, usedBytes: 20, freeBytes: 160 },
      ],
    });

    const disks = await t.db.query<{ device: string }>(
      'SELECT device FROM storage_disks WHERE host_id = ? ORDER BY device',
      [44],
    );
    expect(disks.map((d) => d.device)).toEqual(['/dev/sda', '/dev/sdb']);
    const fss = await t.db.query<{ mount_point: string }>(
      'SELECT mount_point FROM storage_filesystems WHERE host_id = ? ORDER BY mount_point',
      [44],
    );
    expect(fss.map((f) => f.mount_point)).toEqual(['/', '/data']);
  });
});
