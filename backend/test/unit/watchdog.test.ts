import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import type { Db } from '../../src/db/index.js';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { DeviceWatchdog } from '../../src/modules/devices/watchdog.js';

// Never send real ICMP traffic in tests: every probed IP is "unreachable".
vi.mock('../../src/discovery/ping.js', () => ({
  PingProbe: class {
    async sweep(ips: string[]) {
      const results = new Map<string, { reachable: boolean; latencyMs: number | null }>();
      for (const ip of ips) results.set(ip, { reachable: false, latencyMs: null });
      return results;
    }
  },
}));

describe('DeviceWatchdog (P2.10 / P2.11)', () => {
  let db: Db;
  let watchdog: DeviceWatchdog;

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    const bus = createInMemoryBus();
    const events = new EventsService(db, bus);
    watchdog = new DeviceWatchdog(db, events);
  });

  afterAll(async () => {
    await db.close();
  });

  /** Insert an 'online' device whose last_seen is 10 minutes ago. */
  async function insertStaleDevice(name: string, ip: string): Promise<void> {
    const now = new Date().toISOString();
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await db.execute(
      `INSERT INTO devices (name, ip, status, last_seen_at, created_at, updated_at)
       VALUES (?, ?, 'online', ?, ?, ?)`,
      [name, ip, stale, now, now],
    );
  }

  it('reports a real changed count from before/after comparison (P2.10)', async () => {
    await insertStaleDevice('wd-a', '10.98.0.1');
    await insertStaleDevice('wd-b', '10.98.0.2');

    // Both are 'online' but unreachable for >5 min → transition to offline.
    const first = await watchdog.runNow();
    expect(first.scanned).toBe(2);
    expect(first.changed).toBe(2);

    // Second pass: no transitions left.
    const second = await watchdog.runNow();
    expect(second.scanned).toBe(2);
    expect(second.changed).toBe(0);
  });

  it('scans devices beyond the 500-device page limit (P2.11)', async () => {
    // 10.99.x.y — a subnet disjoint from 10.98.0.x above: migration 006 makes
    // devices.ip UNIQUE, so the bulk seed must not collide with earlier rows.
    for (let i = 0; i < 520; i++) {
      await insertStaleDevice(`wd-${i}`, `10.99.${Math.floor(i / 250)}.${(i % 250) + 1}`);
    }
    const result = await watchdog.runNow();
    // 2 from the previous test + all 520 here: every device is scanned across
    // multiple pages — previously devices #501+ were never checked.
    expect(result.scanned).toBe(522);
    expect(result.changed).toBe(520);
  });
});
