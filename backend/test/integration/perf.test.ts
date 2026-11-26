import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, ensureManagedHost, type TestApp } from '../helpers/testApp.js';
import type { DiscoveredDevice } from '../../src/discovery/types.js';
import type { Db } from '../../src/db/index.js';

/** Wrap a Db and count query/execute statements (used by the P3.5 sync tests). */
function countStatements(base: Db): { db: Db; count(): number } {
  let statements = 0;
  const wrap = (d: Db): Db => ({
    dialect: d.dialect,
    async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
      statements++;
      return d.query<T>(sql, params);
    },
    async queryOne<T>(sql: string, params?: unknown[]): Promise<T | undefined> {
      statements++;
      return d.queryOne<T>(sql, params);
    },
    async execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
      statements++;
      return d.execute(sql, params);
    },
    transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
      return d.transaction((tx) => fn(wrap(tx)));
    },
    ping(): Promise<void> {
      return d.ping();
    },
    close(): Promise<void> {
      return d.close();
    },
  });
  return { db: wrap(base), count: () => statements };
}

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

  it('syncFromDevices creates nodes for new devices with one batched INSERT (P3.5)', async () => {
    const { TopologyService } = await import('../../src/modules/topology/topology.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');
    const now = new Date().toISOString();
    const ips = ['10.80.0.1', '10.80.0.2', '10.80.0.3', '10.80.0.4'];
    for (const ip of ips) {
      await t.db.execute(
        `INSERT INTO devices
           (name, ip, mac, hostname, vendor, device_type, os, status, source,
            is_managed, is_monitored, model, type_source, type_confidence,
            subnet, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by)
         VALUES (?, ?, '', '', '', 'server', '', 'unknown', 'manual', 0, 0, '', 'manual', 1, '', '{}', ?, ?, ?, ?, NULL)`,
        [ip, ip, now, now, now, now],
      );
    }
    const devices = await t.db.query<{ id: number; ip: string }>(
      "SELECT id, ip FROM devices WHERE ip LIKE '10.80.0.%'",
    );
    expect(devices).toHaveLength(4);
    // Postgres returns integer ids as strings — normalize before comparing.
    const deviceIds = new Set(devices.map((d) => Number(d.id)));

    const { db, count } = countStatements(t.db);
    const svc = new TopologyService(db, new EventsService(t.db, t.bus));
    const created = await svc.syncFromDevices();
    expect(created.length).toBeGreaterThanOrEqual(4);

    const nodes = await t.db.query<{ device_id: number }>(
      'SELECT device_id FROM topology_nodes WHERE device_id IS NOT NULL',
    );
    expect(nodes.filter((n) => deviceIds.has(Number(n.device_id)))).toHaveLength(4);

    // One INSERT per device would be 2 SELECTs + 4 INSERTs = 6 statements; the
    // multi-row INSERT keeps the whole sync at 3 statements.
    expect(count()).toBeLessThan(6);
  });

  it('syncFromDevices refreshes changed labels with one batched CASE-UPDATE (P3.5)', async () => {
    const { TopologyService } = await import('../../src/modules/topology/topology.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');
    const now = new Date().toISOString();
    const ips = ['10.81.0.1', '10.81.0.2', '10.81.0.3', '10.81.0.4'];
    for (const ip of ips) {
      await t.db.execute(
        `INSERT INTO devices
           (name, ip, mac, hostname, vendor, device_type, os, status, source,
            is_managed, is_monitored, model, type_source, type_confidence,
            subnet, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by)
         VALUES (?, ?, '', '', '', 'server', '', 'unknown', 'manual', 0, 0, '', 'manual', 1, '', '{}', ?, ?, ?, ?, NULL)`,
        [ip, ip, now, now, now, now],
      );
    }
    // First sync creates the nodes (label = device name, label_source = 'auto').
    await new TopologyService(t.db, new EventsService(t.db, t.bus)).syncFromDevices();

    // Rename every device (Devices tab) — the nodes must follow on the next sync.
    for (const ip of ips) {
      await t.db.execute('UPDATE devices SET name = ?, updated_at = ? WHERE ip = ?', [
        `renamed-${ip}`,
        new Date().toISOString(),
        ip,
      ]);
    }

    const { db, count } = countStatements(t.db);
    const created = await new TopologyService(db, new EventsService(t.db, t.bus)).syncFromDevices();
    expect(created).toHaveLength(0);

    const labels = await t.db.query<{ label: string }>(
      `SELECT n.label FROM topology_nodes n JOIN devices d ON d.id = n.device_id WHERE d.ip LIKE '10.81.0.%'`,
    );
    expect(labels).toHaveLength(4);
    expect(labels.every((n) => n.label.startsWith('renamed-'))).toBe(true);

    // One UPDATE per device would be 2 SELECTs + 4 UPDATEs = 6 statements; the
    // CASE-UPDATE keeps the whole sync at 3 statements.
    expect(count()).toBeLessThan(6);
  });

  it('storage alert rule reads all hosts filesystems in one query (P3.6)', async () => {
    const { AlertsService } = await import('../../src/modules/alerts/alerts.service.js');
    const { MetricsService } = await import('../../src/modules/monitoring/metrics.service.js');
    const { StorageService } = await import('../../src/modules/storage/storage.service.js');
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');

    // 4 managed hosts, each with one filesystem at 10% usage.
    const now = new Date().toISOString();
    for (const hid of [51, 52, 53, 54]) {
      await ensureManagedHost(t.db, hid);
      await t.db.execute(
        `INSERT INTO storage_filesystems (host_id, mount_point, device, fs_type, total_bytes, used_bytes, free_bytes, updated_at)
         VALUES (?, '/', '/dev/x', 'ext4', 1000, 100, 900, ?)`,
        [hid, now],
      );
    }

    // Rule targets every host (no hostId) with an unreachable threshold, so the
    // evaluation scans all filesystems but never creates an alert.
    const events = new EventsService(t.db, t.bus);
    const alerts = new AlertsService(
      t.db,
      events,
      new MetricsService(t.db),
      new DevicesService(t.db, events),
      new StorageService(t.db),
    );
    await alerts.createRule({
      name: 'Disk near-full',
      severity: 'warning',
      condition: { type: 'storage', op: '>', threshold: 99 },
      enabled: true,
      cooldownSeconds: 0,
    });

    // Re-run with a statement counter around the whole evaluation.
    const { db, count } = countStatements(t.db);
    const wrapped = new AlertsService(
      db,
      events,
      new MetricsService(t.db),
      new DevicesService(t.db, events),
      new StorageService(db),
    );
    const created = await wrapped.evaluateAll();
    expect(created).toHaveLength(0);

    // Before P3.6: listRules(1) + managed_hosts(1) + filesystems per host(4) =
    // 6 statements. After: one filesystemsForHosts IN (...) replaces the loop.
    expect(count()).toBeLessThan(6);
  });

  it('filesystemsForHosts returns every host with one IN query (P3.6)', async () => {
    const { StorageService } = await import('../../src/modules/storage/storage.service.js');
    const now = new Date().toISOString();
    for (const hid of [61, 62, 63, 64]) {
      await ensureManagedHost(t.db, hid);
      await t.db.execute(
        `INSERT INTO storage_filesystems (host_id, mount_point, device, fs_type, total_bytes, used_bytes, free_bytes, updated_at)
         VALUES (?, '/', '/dev/x', 'ext4', 1000, 100, 900, ?)`,
        [hid, now],
      );
    }

    const { db, count } = countStatements(t.db);
    const byHost = await new StorageService(db).filesystemsForHosts([61, 62, 63, 64]);
    expect([...byHost.keys()].sort((a, b) => a - b)).toEqual([61, 62, 63, 64]);
    expect(byHost.get(63)?.[0]?.mountPoint).toBe('/');
    expect(count()).toBe(1); // one chunked IN (...) SELECT for all four hosts
  });

  it('updateNode records multi-field history in one batched INSERT (P3.7)', async () => {
    const { TopologyService } = await import('../../src/modules/topology/topology.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');

    // A manual node (deviceId = null) so the nodeType change skips the
    // device-propagation UPDATE — the count stays purely node + history writes.
    const base = new TopologyService(t.db, new EventsService(t.db, t.bus));
    const node = await base.createNode({ label: 'p37', nodeType: 'device', x: 0, y: 0 });

    const { db, count } = countStatements(t.db);
    const svc = new TopologyService(db, new EventsService(t.db, t.bus));
    await svc.updateNode(node.id, { label: 'p37-renamed', nodeType: 'server', x: 42, y: 43 });

    // Every changed field must be recorded (same contract as before P3.7).
    const history = await t.db.query<{ field: string; new_value: string }>(
      'SELECT field, new_value FROM topology_history WHERE node_id = ? ORDER BY field',
      [node.id],
    );
    const byField = new Map(history.map((h) => [h.field, h.new_value]));
    expect(byField.get('label')).toBe('p37-renamed');
    expect(byField.get('node_type')).toBe('server');
    expect(byField.get('x')).toBe('42');
    expect(byField.get('y')).toBe('43');

    // Before P3.7: getNode(1) + UPDATE(1) + 4 history INSERTs + getNode(1) = 7
    // statements. After: the 4 history rows arrive in one multi-row INSERT = 4.
    expect(count()).toBeLessThan(6);
  });

  it('upsertDiscovered refreshes existing devices with one batched UPDATE (P3.8)', async () => {
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');

    // Seed 4 existing devices, then re-discover them with changed fields.
    const seed: DiscoveredDevice[] = [1, 2, 3, 4].map((i) => ({
      ip: `10.90.0.${i}`,
      mac: `aa:bb:cc:dd:ee:0${i}`,
      hostname: `old-${i}`,
      vendor: 'OldVendor',
      deviceType: 'switch',
      os: 'TestOS',
      status: 'offline',
      latencyMs: 1,
      metadata: {},
    }));
    await new DevicesService(t.db, new EventsService(t.db, t.bus)).upsertDiscovered(seed, null);

    const refresh: DiscoveredDevice[] = [1, 2, 3, 4].map((i) => ({
      ip: `10.90.0.${i}`,
      mac: `aa:bb:cc:dd:ee:0${i}`,
      hostname: `new-${i}`,
      vendor: 'NewVendor',
      deviceType: 'switch',
      os: 'TestOS',
      status: 'online',
      latencyMs: 1,
      metadata: { vlan: i },
    }));

    const { db, count } = countStatements(t.db);
    expect(await new DevicesService(db, new EventsService(t.db, t.bus)).upsertDiscovered(refresh, null)).toBe(0);

    const rows = await t.db.query<{ ip: string; hostname: string; vendor: string; status: string }>(
      "SELECT ip, hostname, vendor, status FROM devices WHERE ip LIKE '10.90.0.%' ORDER BY ip",
    );
    expect(rows.map((r) => r.hostname)).toEqual(['new-1', 'new-2', 'new-3', 'new-4']);
    expect(rows.map((r) => r.vendor)).toEqual(['NewVendor', 'NewVendor', 'NewVendor', 'NewVendor']);
    expect(rows.every((r) => r.status === 'online')).toBe(true);

    // Before P3.8: 1 IN-SELECT + 4 UPDATEs = 5 statements; after: 1 + 1 = 2.
    expect(count()).toBeLessThan(5);

    // Empty discovered fields must preserve the stored values (CASE logic).
    const blank: DiscoveredDevice[] = [1, 2, 3, 4].map((i) => ({
      ip: `10.90.0.${i}`,
      mac: '',
      hostname: '',
      vendor: '',
      deviceType: 'switch',
      os: 'TestOS',
      status: 'online',
      latencyMs: 1,
      metadata: {},
    }));
    await new DevicesService(t.db, new EventsService(t.db, t.bus)).upsertDiscovered(blank, null);
    const afterBlank = await t.db.query<{ hostname: string; vendor: string }>(
      "SELECT hostname, vendor FROM devices WHERE ip LIKE '10.90.0.%'",
    );
    expect(afterBlank.every((r) => r.hostname.startsWith('new-') && r.vendor === 'NewVendor')).toBe(true);
  });

  it('evaluateAll pre-fetches existing alerts per rule, not per result (P3.9)', async () => {
    const { AlertsService } = await import('../../src/modules/alerts/alerts.service.js');
    const { MetricsService } = await import('../../src/modules/monitoring/metrics.service.js');
    const { StorageService } = await import('../../src/modules/storage/storage.service.js');
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');

    // 4 online devices + a device rule that fires on every one of them.
    const now = new Date().toISOString();
    for (const i of [1, 2, 3, 4]) {
      await t.db.execute(
        `INSERT INTO devices
           (name, ip, mac, hostname, vendor, device_type, os, status, source,
            is_managed, is_monitored, model, type_source, type_confidence,
            subnet, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by)
         VALUES (?, ?, '', '', '', 'server', '', 'online', 'manual', 0, 0, '', 'manual', 1, '', '{}', ?, ?, ?, ?, NULL)`,
        [`dev-${i}`, `10.91.0.${i}`, now, now, now, now],
      );
    }
    const events = new EventsService(t.db, t.bus);
    const alerts = new AlertsService(
      t.db,
      events,
      new MetricsService(t.db),
      new DevicesService(t.db, events),
      new StorageService(t.db),
    );
    const rule = await alerts.createRule({
      name: 'All online',
      severity: 'warning',
      condition: { type: 'device', state: 'online' },
      enabled: true,
      cooldownSeconds: 0,
      throttleSeconds: 3600, // keep the steady-state pass inside the throttle window
    });

    // Run every pass through the SAME wrapped service — sustainedFor state is
    // per-instance, so a fresh instance would start the 2-pass cycle over.
    // Pass 1 records sustained starts; pass 2 fires → alerts are created;
    // pass 3 re-arms sustainedFor; pass 4 fires again and every result hits
    // the existence/throttle path.
    const { db, count } = countStatements(t.db);
    const wrapped = new AlertsService(
      db,
      events,
      new MetricsService(t.db),
      new DevicesService(t.db, events),
      new StorageService(t.db),
    );
    await wrapped.evaluateAll();
    await wrapped.evaluateAll();
    await wrapped.evaluateAll();
    const before = count();
    const created = await wrapped.evaluateAll();
    expect(created).toHaveLength(0);

    // Only AlertsService's own DB statements are counted (metrics/devices/
    // storage run on the unwrapped db). Before P3.9: listRules(1) + N×
    // existence SELECT = 1+N. After: listRules(1) + two bulk SELECTs = 3.
    expect(count() - before).toBeLessThan(5);
  });

  it('device rules evaluate ALL devices, not just the first 500 (P3.10)', async () => {
    const { AlertsService } = await import('../../src/modules/alerts/alerts.service.js');
    const { MetricsService } = await import('../../src/modules/monitoring/metrics.service.js');
    const { StorageService } = await import('../../src/modules/storage/storage.service.js');
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');

    // 510 devices with status 'unknown', inserted via chunked multi-row
    // INSERTs (no per-device events — this is inventory seeding, not a scan).
    const now = new Date().toISOString();
    for (let i = 0; i < 510; i += 100) {
      const chunk = Array.from({ length: Math.min(100, 510 - i) }, (_, j) => i + j);
      const params: unknown[] = [];
      for (const n of chunk) {
        params.push(`d-${n}`, `10.92.0.${n}`, now, now, now, now);
      }
      await t.db.execute(
        `INSERT INTO devices
           (name, ip, mac, hostname, vendor, device_type, os, status, source,
            is_managed, is_monitored, model, type_source, type_confidence,
            subnet, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by)
         VALUES ${chunk.map(() => "(?, ?, '', '', '', 'server', '', 'unknown', 'manual', 0, 0, '', 'manual', 1, '', '{}', ?, ?, ?, ?, NULL)").join(', ')}`,
        params,
      );
    }
    // `list({limit:500})` orders by status DESC, ip ASC — '10.92.0.99' is the
    // lexicographically last ip, so it sat beyond the old 500-row window.
    const tail = await t.db.queryOne<{ id: number }>("SELECT id FROM devices WHERE ip = '10.92.0.99'");
    expect(tail).toBeDefined();

    const events = new EventsService(t.db, t.bus);
    const alerts = new AlertsService(
      t.db,
      events,
      new MetricsService(t.db),
      new DevicesService(t.db, events),
      new StorageService(t.db),
    );
    const rule = await alerts.createRule({
      name: 'All unknown',
      severity: 'warning',
      condition: { type: 'device', state: 'unknown' },
      enabled: true,
      cooldownSeconds: 0,
    });

    // Pass 1 records sustained starts; pass 2 produces one result per device.
    const first = await alerts.evaluateRule(rule);
    expect(first).toHaveLength(0);
    const results = await alerts.evaluateRule(rule);
    expect(results.length).toBeGreaterThan(500);
    expect(results.some((r) => r.sourceId === Number(tail!.id))).toBe(true);
  });

  it('event handling reads automations from cache, not one SELECT per event (P3.11)', async () => {
    const { AutomationService } = await import('../../src/modules/automation/automation.service.js');
    const { MetricsService } = await import('../../src/modules/monitoring/metrics.service.js');
    const { StorageService } = await import('../../src/modules/storage/storage.service.js');
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');
    const { AlertsService } = await import('../../src/modules/alerts/alerts.service.js');

    // Seed one enabled event-triggered automation directly (bypasses the CRUD
    // route so the statement counter starts clean).
    const now = new Date().toISOString();
    await t.db.execute(
      `INSERT INTO automations
         (name, description, trigger, condition, actions, enabled,
          max_executions_per_hour, cooldown_seconds, created_at, updated_at)
       VALUES (?, '', ?, '{}', '[]', 1, 10, 60, ?, ?)`,
      ['P3.11 cache test', JSON.stringify({ type: 'event', eventType: 'device.offline' }), now, now],
    );

    const { db, count } = countStatements(t.db);
    const events = new EventsService(db, t.bus);
    const automation = new AutomationService(
      db,
      t.bus,
      events,
      new MetricsService(db),
      new DevicesService(db, events),
      new StorageService(db),
      new AlertsService(db, events, new MetricsService(db), new DevicesService(db, events), new StorageService(db)),
    );
    automation.start();
    try {
      // Events that do NOT match the trigger: onEvent only runs the cached
      // list() per event — no evaluateAndRun, no budget SELECT.
      for (let i = 0; i < 5; i++) {
        t.bus.publish({
          type: 'perf.p3.11.ignore',
          severity: 'info',
          sourceType: 'test',
          sourceId: 'x',
          message: 'x',
        });
        // Wait for the async handler to FULLY finish (cache warm) before the
        // next event. publish itself is synchronous, and on Postgres the
        // handler's list() resolves on an I/O macrotask — setImmediate can
        // fire before that, so a setTimeout tick is needed. This mirrors
        // production: emitters await their DB work between events.
        await new Promise((r) => setTimeout(r, 25));
      }
      // Before P3.11: 1 SELECT per event = 5; after: 1 SELECT (cache hit).
      expect(count()).toBeLessThan(5);
    } finally {
      automation.stop();
    }
  });

  it('evaluateAll shares one device inventory read across all device rules (P3.12)', async () => {
    const { AlertsService } = await import('../../src/modules/alerts/alerts.service.js');
    const { MetricsService } = await import('../../src/modules/monitoring/metrics.service.js');
    const { StorageService } = await import('../../src/modules/storage/storage.service.js');
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');

    // Isolate: earlier tests in this file seed devices (P3.10 adds 510) and
    // rules (P3.6 storage rule would run 2 more SELECTs per pass), which would
    // break the exact statement count.
    await t.db.execute('DELETE FROM devices');
    await t.db.execute('DELETE FROM alert_rules');

    // 4 devices (one page) so listAll() is exactly one page + tail probe.
    const now = new Date().toISOString();
    for (const i of [1, 2, 3, 4]) {
      await t.db.execute(
        `INSERT INTO devices
           (name, ip, mac, hostname, vendor, device_type, os, status, source,
            is_managed, is_monitored, model, type_source, type_confidence,
            subnet, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by)
         VALUES (?, ?, '', '', '', 'server', '', 'online', 'manual', 0, 0, '', 'manual', 1, '', '{}', ?, ?, ?, ?, NULL)`,
        [`dev-${i}`, `10.93.0.${i}`, now, now, now, now],
      );
    }
    const events = new EventsService(t.db, t.bus);
    const alerts = new AlertsService(
      t.db,
      events,
      new MetricsService(t.db),
      new DevicesService(t.db, events),
      new StorageService(t.db),
    );
    // Five device rules with a state no device has → no results, so the pass
    // only exercises the device inventory read (no upsert/loadAlertsByKey).
    for (let i = 0; i < 5; i++) {
      await alerts.createRule({
        name: `No match ${i}`,
        severity: 'warning',
        condition: { type: 'device', state: 'offline' },
        enabled: true,
        cooldownSeconds: 0,
      });
    }

    // All services must sit on the wrapped db — devices.listAll runs through
    // DevicesService, so counting only AlertsService's own statements (as in
    // P3.9) would hide the very query this test targets.
    const { db, count } = countStatements(t.db);
    const wrappedEvents = new EventsService(db, t.bus);
    const wrapped = new AlertsService(
      db,
      wrappedEvents,
      new MetricsService(db),
      new DevicesService(db, wrappedEvents),
      new StorageService(db),
    );
    const created = await wrapped.evaluateAll();
    expect(created).toHaveLength(0);

    // listAll() is keyset-paginated: one non-empty page + one empty tail
    // probe = 2 SELECTs per call. Before P3.12: listRules(1) + 5×2 = 11.
    // After: listRules(1) + 1×2 shared = 3.
    expect(count()).toBeLessThan(4);
  });

  it('interval automations share one device inventory read across the pass (P3.13)', async () => {
    const { AutomationService } = await import('../../src/modules/automation/automation.service.js');
    const { MetricsService } = await import('../../src/modules/monitoring/metrics.service.js');
    const { StorageService } = await import('../../src/modules/storage/storage.service.js');
    const { DevicesService } = await import('../../src/modules/devices/devices.service.js');
    const { EventsService } = await import('../../src/modules/events/events.service.js');
    const { AlertsService } = await import('../../src/modules/alerts/alerts.service.js');

    // Isolate: clear devices + automations seeded by earlier tests in this file.
    await t.db.execute('DELETE FROM devices');
    await t.db.execute('DELETE FROM automations');

    const now = new Date().toISOString();
    for (const i of [1, 2, 3, 4]) {
      await t.db.execute(
        `INSERT INTO devices
           (name, ip, mac, hostname, vendor, device_type, os, status, source,
            is_managed, is_monitored, model, type_source, type_confidence,
            subnet, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by)
         VALUES (?, ?, '', '', '', 'server', '', 'online', 'manual', 0, 0, '', 'manual', 1, '', '{}', ?, ?, ?, ?, NULL)`,
        [`dev-${i}`, `10.94.0.${i}`, now, now, now, now],
      );
    }
    // Three interval automations whose device condition never matches (devices
    // are 'online', condition wants 'offline') — the pass still exercises the
    // inventory read for each of them.
    const base = new AutomationService(
      t.db,
      t.bus,
      new EventsService(t.db, t.bus),
      new MetricsService(t.db),
      new DevicesService(t.db, new EventsService(t.db, t.bus)),
      new StorageService(t.db),
      new AlertsService(t.db, new EventsService(t.db, t.bus), new MetricsService(t.db), new DevicesService(t.db, new EventsService(t.db, t.bus)), new StorageService(t.db)),
    );
    for (let i = 0; i < 3; i++) {
      await base.create({
        name: `Interval no match ${i}`,
        description: '',
        trigger: { type: 'interval', intervalSeconds: 60 },
        condition: { type: 'device', state: 'offline' },
        actions: [{ type: 'create_alert', message: 'x', severity: 'warning' }],
        enabled: true,
      });
    }

    const { db, count } = countStatements(t.db);
    const events = new EventsService(db, t.bus);
    const wrapped = new AutomationService(
      db,
      t.bus,
      events,
      new MetricsService(db),
      new DevicesService(db, events),
      new StorageService(db),
      new AlertsService(db, events, new MetricsService(db), new DevicesService(db, events), new StorageService(db)),
    );
    // Private engine loop — invoked directly; start() is not needed.
    await (wrapped as unknown as { runIntervalAutomations(): Promise<void> }).runIntervalAutomations();

    // Before P3.13: cachedList(1) + 3× (budget COUNT + listAll(2)) = 10.
    // After: cachedList(1) + shared listAll(2) + 3× budget COUNT = 6.
    expect(count()).toBeLessThan(8);
  });
});
