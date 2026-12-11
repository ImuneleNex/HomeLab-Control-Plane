import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus, type EventBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { MetricsService } from '../../src/modules/monitoring/metrics.service.js';
import { DevicesService } from '../../src/modules/devices/devices.service.js';
import { StorageService } from '../../src/modules/storage/storage.service.js';
import { AlertsService } from '../../src/modules/alerts/alerts.service.js';
import { buildOverview } from '../../src/modules/monitoring/collector.js';
import { ensureManagedHost } from '../helpers/testApp.js';
import type { Db } from '../../src/db/index.js';

/**
 * Regression: latest()/latestByHost() grouped by (host_id, name) WITHOUT the
 * labels column — every series of a multi-series metric collapsed into one
 * row (the most recent insert). On a multi-disk host the dashboard overview
 * showed a single arbitrary disk and one temperature sensor, and label-scoped
 * metric alert rules could never match a series that was not the newest one.
 */
describe('metrics keep their label dimensions', () => {
  let db: Db;
  let bus: EventBus;
  let metrics: MetricsService;

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    bus = createInMemoryBus();
    await ensureManagedHost(db, 1);
    metrics = new MetricsService(db);
  });

  afterAll(async () => {
    await bus.close();
    await db.close();
  });

  it('latestByHost returns every disk mount and temperature sensor', async () => {
    await metrics.ingest(1, [
      { name: 'disk.usage_percent', value: 50, unit: '%', labels: { mount: '/' } },
      { name: 'disk.usage_percent', value: 90, unit: '%', labels: { mount: '/data' } },
      { name: 'temp.celsius', value: 45, unit: '°C', labels: { sensor: 'cpu' } },
      { name: 'temp.celsius', value: 38, unit: '°C', labels: { sensor: 'disk' } },
      { name: 'cpu.usage_percent', value: 12, unit: '%' },
    ]);

    const byHost = await metrics.latestByHost();
    const samples = [...byHost.get(1)!.values()];
    const disks = samples.filter((s) => s.name === 'disk.usage_percent');
    const temps = samples.filter((s) => s.name === 'temp.celsius');
    expect(disks).toHaveLength(2);
    expect(temps).toHaveLength(2);

    // The dashboard overview groups them by mount/sensor label.
    const overview = buildOverview(samples.map((s) => ({ name: s.name, value: s.value, labels: s.labels })));
    expect(overview.disks).toEqual({ '/': 50, '/data': 90 });
    expect(overview.temps).toEqual({ cpu: 45, disk: 38 });
    expect(overview.cpu).toBe(12);
  });

  it('a later sample of one series does not hide the others', async () => {
    await metrics.ingest(1, [{ name: 'disk.usage_percent', value: 55, unit: '%', labels: { mount: '/' } }]);

    const latest = await metrics.latest(1, ['disk.usage_percent']);
    expect(latest).toHaveLength(2);
    expect(latest.find((m) => m.labels.mount === '/')?.value).toBe(55);
    expect(latest.find((m) => m.labels.mount === '/data')?.value).toBe(90);
  });

  it('label-scoped alert rules match their own series, not the newest one', async () => {
    const events = new EventsService(db, bus);
    const alerts = new AlertsService(
      db,
      events,
      metrics,
      new DevicesService(db, events),
      new StorageService(db),
    );

    // Rule targets mount '/' with threshold 40: the '/' series (55) must fire.
    // Old code: only the '/data' row (90, newest) existed → labelsMatch failed
    // → the rule never fired.
    await alerts.createRule({
      name: 'root fs busy',
      severity: 'warning',
      condition: {
        type: 'metric',
        hostId: 1,
        metric: 'disk.usage_percent',
        labels: { mount: '/' },
        op: '>',
        threshold: 40,
      },
      cooldownSeconds: 0,
      throttleSeconds: 0,
    });
    // A second rule with threshold 60 must NOT fire ('/' is 55) even though
    // '/data' is 90 — series stay isolated.
    await alerts.createRule({
      name: 'root fs critical',
      severity: 'critical',
      condition: {
        type: 'metric',
        hostId: 1,
        metric: 'disk.usage_percent',
        labels: { mount: '/' },
        op: '>',
        threshold: 60,
      },
      cooldownSeconds: 0,
      throttleSeconds: 0,
    });

    // sustainedFor arms on the first pass; the second pass produces results.
    expect(await alerts.evaluateAll()).toHaveLength(0);
    const created = await alerts.evaluateAll();
    expect(created).toHaveLength(1);
    expect(created[0]!.message).toContain('root fs busy');
    expect(created[0]!.data.labels).toEqual({ mount: '/' });
    expect(created[0]!.data.value).toBe(55);
  });
});
