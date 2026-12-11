import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus, type DomainEvent, type EventBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { DevicesService } from '../../src/modules/devices/devices.service.js';
import type { CommandResult, Executor } from '../../src/discovery/executor.js';
import type { Db } from '../../src/db/index.js';

/**
 * Regression: the watchdog's offline grace period was measured from the
 * persisted last_seen_at, which is only written on status TRANSITIONS (and by
 * discovery scans) — never on successful probes. A device that had been online
 * for hours was flipped to 'offline' by its very first failed probe, while a
 * device that had just come online kept the 'online' status for 5 minutes
 * AFTER it actually went down. The grace period is now measured from the last
 * SUCCESSFUL probe (engine-local clock, seeded from last_seen_at after a
 * restart).
 */

/** Platform-neutral fake ping: output parses the same on win32 and POSIX. */
class FakePingExecutor implements Executor {
  online = true;

  async run(_cmd: string, _args: string[]): Promise<CommandResult> {
    if (this.online) {
      return { stdout: 'Reply from 10.0.0.5: bytes=32 time<1ms TTL=64', stderr: '', code: 0 };
    }
    return { stdout: 'Reply from 10.0.0.5: Destination host unreachable.', stderr: '', code: 1 };
  }
}

describe('device watchdog offline grace period', () => {
  let db: Db;
  let bus: EventBus;
  let events: EventsService;
  let executor: FakePingExecutor;

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    bus = createInMemoryBus();
    events = new EventsService(db, bus);
    executor = new FakePingExecutor();
  });

  afterAll(async () => {
    await bus.close();
    await db.close();
  });

  it('holds a long-online device through the first failed probes, then goes offline after 5 minutes', async () => {
    const devices = new DevicesService(db, events, executor);
    const device = await devices.create({ ip: '10.66.0.5' }, null);
    // Simulate hours of uptime: status 'online', persisted last_seen_at 3 h ago.
    const hoursAgo = new Date(Date.now() - 3 * 3600_000).toISOString();
    await db.execute('UPDATE devices SET status = ?, last_seen_at = ? WHERE id = ?', [
      'online',
      hoursAgo,
      device.id,
    ]);

    vi.useFakeTimers();
    try {
      const offlineEvents: DomainEvent[] = [];
      const off = bus.subscribe((e) => {
        if (e.type === 'device.offline') offlineEvents.push(e);
      });

      // Tick 1: probe succeeds → grace clock refreshed (no status change).
      executor.online = true;
      await devices.runWatchdog();
      expect((await devices.get(device.id))?.status).toBe('online');

      // Tick 2: probe fails — but it was reachable at the last tick, so the
      // grace period holds. Old code: last_seen_at was 3 h old → immediate offline.
      executor.online = false;
      await devices.runWatchdog();
      expect((await devices.get(device.id))?.status).toBe('online');
      expect(offlineEvents).toHaveLength(0);

      // 5+ minutes of continuous failure → offline transition + event.
      vi.advanceTimersByTime(6 * 60_000);
      await devices.runWatchdog();
      expect((await devices.get(device.id))?.status).toBe('offline');
      expect(offlineEvents).toHaveLength(1);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks an already-down device offline on the first tick (seeded from last_seen_at)', async () => {
    // A FRESH service instance (empty grace map) — like a backend restart.
    const devices = new DevicesService(db, events, executor);
    const device = await devices.create({ ip: '10.66.0.9' }, null);
    const hoursAgo = new Date(Date.now() - 3 * 3600_000).toISOString();
    await db.execute('UPDATE devices SET status = ?, last_seen_at = ? WHERE id = ?', [
      'online',
      hoursAgo,
      device.id,
    ]);

    executor.online = false;
    await devices.runWatchdog();
    // The grace clock seeds from last_seen_at (3 h ago) → grace already expired.
    expect((await devices.get(device.id))?.status).toBe('offline');
    executor.online = true;
  });

  it('brings a device back online when the probe succeeds again', async () => {
    const devices = new DevicesService(db, events, executor);
    const device = await devices.create({ ip: '10.66.0.12' }, null);
    executor.online = false;
    await devices.runWatchdog(); // unknown → (grace expired via last_seen seed) → offline
    expect((await devices.get(device.id))?.status).toBe('offline');

    executor.online = true;
    await devices.runWatchdog();
    expect((await devices.get(device.id))?.status).toBe('online');
  });
});
