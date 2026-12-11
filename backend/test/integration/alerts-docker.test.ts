import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus, type EventBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { MetricsService } from '../../src/modules/monitoring/metrics.service.js';
import { DevicesService } from '../../src/modules/devices/devices.service.js';
import { StorageService } from '../../src/modules/storage/storage.service.js';
import { AlertsService, type DockerClientsLike } from '../../src/modules/alerts/alerts.service.js';
import type { Db } from '../../src/db/index.js';

/**
 * Regression: docker alert rules produced `sourceId: String(containerId)`
 * (a 64-char hex string), which `upsertAlert` coerced with Number() → NaN.
 * In SQLite the NaN bound as NULL (dedupe keys never matched → a duplicate
 * alert + notification on every evaluation cycle); in Postgres the INSERT
 * failed outright. Since migration 008 alerts.source_id is TEXT and the
 * service no longer coerces, so hex ids round-trip and dedupe works.
 */

const CONTAINER_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdefabcdefabcdefabcd';
const OTHER_CONTAINER_ID = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100';

describe('docker alert rules (regression: hex source_id / NaN)', () => {
  let db: Db;
  let bus: EventBus;
  let alerts: AlertsService;

  const fakeClients: DockerClientsLike = {
    clientFor: async () => ({
      listContainers: async () => [
        { Id: CONTAINER_ID, Names: ['/web-app'], State: 'exited' },
        { Id: OTHER_CONTAINER_ID, Names: ['/db'], State: 'exited' },
        { Id: '00112233445566778899aabbccddeeff00112233445566778899aabbccddee', Names: ['/healthy'], State: 'running' },
      ],
    }),
  };

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    bus = createInMemoryBus();
    const events = new EventsService(db, bus);
    alerts = new AlertsService(db, events, new MetricsService(db), new DevicesService(db, events), new StorageService(db), fakeClients);
    await alerts.createRule({
      name: 'container down',
      severity: 'critical',
      condition: { type: 'docker', hostId: 1, state: 'exited' },
      // throttle 0 → every re-evaluation of a persistent condition updates the
      // existing alert instead of being throttled; dedupe must still hold.
      cooldownSeconds: 0,
      throttleSeconds: 0,
    });
  });

  afterAll(async () => {
    await bus.close();
    await db.close();
  });

  it('creates one alert per exited container, keyed by the hex container id', async () => {
    // sustainedFor arms on the first pass even with forSeconds=0.
    expect(await alerts.evaluateAll()).toHaveLength(0);

    const created = await alerts.evaluateAll();
    expect(created).toHaveLength(2); // two exited containers; 'running' skipped
    for (const alert of created) {
      expect([CONTAINER_ID, OTHER_CONTAINER_ID]).toContain(alert.sourceId);
      expect(typeof alert.sourceId).toBe('string');
    }
  });

  it('does not duplicate alerts on re-evaluation (dedupe by hex source id)', async () => {
    await alerts.evaluateAll();
    await alerts.evaluateAll();

    const all = await alerts.listAlerts();
    expect(all).toHaveLength(2);
    const ids = all.map((a) => a.sourceId).sort();
    expect(ids).toEqual([CONTAINER_ID, OTHER_CONTAINER_ID].sort());
  });

  it('reads the hex source id back unchanged (no NaN round-trip)', async () => {
    const all = await alerts.listAlerts();
    const dockerAlert = all.find((a) => a.sourceId === CONTAINER_ID);
    expect(dockerAlert).toBeDefined();
    expect(dockerAlert!.sourceId).not.toBeNull();
    expect(Number.isNaN(Number(dockerAlert!.sourceId))).toBe(true); // hex stays a string, not a coerced number
  });
});
