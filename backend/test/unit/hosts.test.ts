import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import type { Db } from '../../src/db/index.js';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { ManagedHostService } from '../../src/modules/monitoring/hosts.service.js';

describe('ManagedHostService.remove (P2.12)', () => {
  let db: Db;
  let hosts: ManagedHostService;

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    const bus = createInMemoryBus();
    const events = new EventsService(db, bus);
    hosts = new ManagedHostService(db, events);
  });

  afterAll(async () => {
    await db.close();
  });

  it('removes storage_disks and storage_filesystems rows with the host', async () => {
    const created = await hosts.create({ name: 'p2-12-host', address: '10.9.9.1' });
    const id = created.id;
    const now = new Date().toISOString();

    await db.execute(
      'INSERT INTO metrics (host_id, name, value, unit, collected_at) VALUES (?, ?, ?, ?, ?)',
      [id, 'cpu.usage_percent', 5, '%', now],
    );
    await db.execute(
      `INSERT INTO storage_disks (host_id, device, status, updated_at) VALUES (?, ?, 'ok', ?)`,
      [id, '/dev/sda', now],
    );
    await db.execute(
      `INSERT INTO storage_filesystems (host_id, mount_point, fs_type, updated_at) VALUES (?, '/', 'ext4', ?)`,
      [id, now],
    );

    // A second host must be unaffected by the first one's removal.
    const other = await hosts.create({ name: 'p2-12-other', address: '10.9.9.2' });
    await db.execute(
      `INSERT INTO storage_disks (host_id, device, status, updated_at) VALUES (?, '/dev/sdb', 'ok', ?)`,
      [other.id, now],
    );

    const removed = await hosts.remove(id);
    expect(removed).toBe(true);

    const hostRows = await db.query('SELECT id FROM managed_hosts WHERE id = ?', [id]);
    const metricRows = await db.query('SELECT id FROM metrics WHERE host_id = ?', [id]);
    const diskRows = await db.query('SELECT id FROM storage_disks WHERE host_id = ?', [id]);
    const fsRows = await db.query('SELECT id FROM storage_filesystems WHERE host_id = ?', [id]);
    expect(hostRows).toHaveLength(0);
    expect(metricRows).toHaveLength(0);
    expect(diskRows).toHaveLength(0);
    expect(fsRows).toHaveLength(0);

    // Other host's storage survives.
    const otherDisk = await db.query('SELECT id FROM storage_disks WHERE host_id = ?', [other.id]);
    expect(otherDisk).toHaveLength(1);
  });

  it('returns false for an unknown host without touching anything', async () => {
    const removed = await hosts.remove(999_999);
    expect(removed).toBe(false);
    const rows = await db.query('SELECT id FROM managed_hosts WHERE id = 999999');
    expect(rows).toHaveLength(0);
  });
});
