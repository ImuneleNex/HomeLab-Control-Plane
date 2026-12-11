import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus, type EventBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { MetricsService } from '../../src/modules/monitoring/metrics.service.js';
import { DevicesService } from '../../src/modules/devices/devices.service.js';
import { StorageService } from '../../src/modules/storage/storage.service.js';
import { AlertsService } from '../../src/modules/alerts/alerts.service.js';
import { AutomationService } from '../../src/modules/automation/automation.service.js';
import type { Db } from '../../src/db/index.js';

/**
 * Regression: the P3.11 automations cache is only invalidated on CRUD
 * mutations, so the cached `lastRunAt` went stale after the first run and
 * the cooldown check read that stale value — effectively disabling the
 * cooldown for event-triggered scenarios (an event storm re-ran the actions,
 * e.g. duplicate docker restarts). The engine now tracks last-run time
 * locally and refuses overlapping runs of the same automation.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error('waitFor timed out');
}

describe('automation cooldown (regression: stale engine cache)', () => {
  let db: Db;
  let bus: EventBus;
  let service: AutomationService;

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    bus = createInMemoryBus();
    const events = new EventsService(db, bus);
    const metrics = new MetricsService(db);
    const devices = new DevicesService(db, events);
    const storage = new StorageService(db);
    const alerts = new AlertsService(db, events, metrics, devices, storage);
    service = new AutomationService(db, bus, events, metrics, devices, storage, alerts);
    service.start();
  });

  afterAll(async () => {
    service.stop();
    await bus.close();
    await db.close();
  });

  async function emitPing() {
    bus.publish({
      type: 'test.ping',
      severity: 'info',
      sourceType: 'test',
      sourceId: 1,
      message: 'ping',
    });
  }

  it('blocks a second run inside the cooldown window', async () => {
    const automation = await service.create(
      {
        name: 'cooldown-test',
        trigger: { type: 'event', eventType: 'test.ping' },
        condition: { type: 'event', eventType: 'test.ping' },
        actions: [{ type: 'create_alert', message: 'ping received' }],
        cooldownSeconds: 3600,
        maxExecutionsPerHour: 100,
      },
      null,
    );

    await emitPing();
    await waitFor(async () => (await service.runs(automation.id)).length === 1);

    // A burst of further events must all be blocked by the cooldown.
    await emitPing();
    await emitPing();
    await emitPing();
    await sleep(500);

    expect(await service.runs(automation.id)).toHaveLength(1);
  });

  it('runs again after the cooldown expires', async () => {
    const automation = await service.create(
      {
        name: 'cooldown-expiry-test',
        trigger: { type: 'event', eventType: 'test.ping' },
        condition: { type: 'event', eventType: 'test.ping' },
        actions: [{ type: 'create_alert', message: 'ping received' }],
        cooldownSeconds: 1,
        maxExecutionsPerHour: 100,
      },
      null,
    );

    await emitPing();
    await waitFor(async () => (await service.runs(automation.id)).length === 1);

    await sleep(1200); // let the 1 s cooldown lapse
    await emitPing();
    await waitFor(async () => (await service.runs(automation.id)).length === 2);

    expect(await service.runs(automation.id)).toHaveLength(2);
  });

  // ---------- hourly budget (regression: skipped runs inflated the counter) ----------

  it('does not let budget-skipped runs block real executions', async () => {
    // Seed 5 skipped records inside the last hour — more than the budget.
    const automation = await service.create(
      {
        name: 'budget-starvation-test',
        trigger: { type: 'event', eventType: 'test.ping' },
        condition: { type: 'event', eventType: 'test.ping' },
        actions: [{ type: 'create_alert', message: 'ping received' }],
        cooldownSeconds: 0,
        maxExecutionsPerHour: 2,
      },
      null,
    );
    const now = new Date().toISOString();
    for (let i = 0; i < 5; i++) {
      await db.execute(
        `INSERT INTO automation_runs (automation_id, triggered_at, condition_met, status, result, error, created_at)
         VALUES (?, ?, 0, 'skipped', '[]', 'превышен лимит запусков за час', ?)`,
        [automation.id, now, now],
      );
    }

    // Before the fix the 5 seeded skips counted against the budget (5 >= 2)
    // and the automation never ran again. Real runs must still execute.
    await emitPing();
    await waitFor(async () => (await service.runs(automation.id, 200)).filter((r) => r.status === 'completed').length === 1);

    const completed = (await service.runs(automation.id, 200)).filter((r) => r.status === 'completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]!.conditionMet).toBe(true);
  });

  it('counts only real runs toward the budget and run_count', async () => {
    const automation = await service.create(
      {
        name: 'budget-exhaustion-test',
        trigger: { type: 'event', eventType: 'test.ping' },
        condition: { type: 'event', eventType: 'test.ping' },
        actions: [{ type: 'create_alert', message: 'ping received' }],
        cooldownSeconds: 0,
        maxExecutionsPerHour: 1,
      },
      null,
    );

    await emitPing(); // real run #1 (budget: 1/1)
    await waitFor(async () => (await service.runs(automation.id)).filter((r) => r.status === 'completed').length === 1);

    await emitPing(); // budget exhausted → skipped record
    await emitPing(); // another skip
    await sleep(500);

    const runs = await service.runs(automation.id, 200);
    const completed = runs.filter((r) => r.status === 'completed');
    const skipped = runs.filter((r) => r.status === 'skipped');
    expect(completed).toHaveLength(1);
    expect(skipped.length).toBeGreaterThanOrEqual(1);

    // run_count must track real runs only (skips must not inflate it).
    const record = await service.get(automation.id);
    expect(record?.runCount).toBe(1);
  });
});
