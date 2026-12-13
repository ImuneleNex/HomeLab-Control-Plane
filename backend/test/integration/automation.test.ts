import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { createTestApp, ensureManagedHost, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';
import type { AutomationService } from '../../src/modules/automation/automation.service.js';
import type { MetricsService } from '../../src/modules/monitoring/metrics.service.js';

describe('automation API', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    // P2.18: metrics.host_id is FK'd to managed_hosts — the metric dry-run
    // tests ingest against host id 1.
    await ensureManagedHost(t.db, 1);
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  it('creates an automation', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'Notify on device offline',
        description: 'Отправить уведомление при падении устройства',
        trigger: { type: 'event', eventType: 'device.offline' },
        condition: { type: 'event', eventType: 'device.offline' },
        actions: [{ type: 'create_alert', message: 'Устройство недоступно', severity: 'warning' }],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { automation: { id: number; enabled: boolean } };
    expect(body.automation.id).toBeGreaterThan(0);
    expect(body.automation.enabled).toBe(true);
  });

  it('rejects unsupported action types', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'Bad',
        trigger: { type: 'event' },
        actions: [{ type: 'rm_rf' }],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects invalid triggers', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'Bad trigger',
        trigger: { type: 'cron' },
        actions: [{ type: 'create_alert' }],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('lists automations and runs', async () => {
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(list.statusCode).toBe(200);
    expect((JSON.parse(list.body) as { automations: unknown[] }).automations).toHaveLength(1);

    const runs = await t.app.inject({
      method: 'GET',
      url: '/api/automations/runs',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(runs.statusCode).toBe(200);
    expect((JSON.parse(runs.body) as { runs: unknown[] }).runs).toEqual([]);
  });

  it('supports docker actions but caps their rate', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'Restart on exit',
        trigger: { type: 'event', eventType: 'docker.container.exit' },
        actions: [{ type: 'docker_restart', hostId: 1, containerName: 'nginx' }],
        maxExecutionsPerHour: 200, // exceeds the docker-action cap of 60
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('updates and deletes an automation', async () => {
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const { automations } = JSON.parse(list.body) as { automations: Array<{ id: number }> };
    const id = automations[0]!.id;

    const updated = await t.app.inject({
      method: 'PUT',
      url: `/api/automations/${id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { enabled: false },
    });
    expect(updated.statusCode).toBe(200);
    expect((JSON.parse(updated.body) as { automation: { enabled: boolean } }).automation.enabled).toBe(false);

    const deleted = await t.app.inject({
      method: 'DELETE',
      url: `/api/automations/${id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(deleted.statusCode).toBe(200);
  });

  it('rejects an interval trigger without a sane intervalSeconds (P2.6)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'Bad interval',
        trigger: { type: 'interval', intervalSeconds: 0 },
        actions: [{ type: 'create_alert' }],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('accepts a valid interval trigger (P2.6)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'Good interval',
        trigger: { type: 'interval', intervalSeconds: 60 },
        actions: [{ type: 'create_alert' }],
      },
    });
    expect(res.statusCode).toBe(201);
  });

  it('engine evaluates interval automations no faster than intervalSeconds (P2.6)', async () => {
    vi.useFakeTimers();
    try {
      const svc = (t.app as any).ctx.automation as AutomationService;
      const created = await svc.create({
        name: 'Interval ticker',
        trigger: { type: 'interval', intervalSeconds: 60 },
        actions: [{ type: 'create_alert', message: 'tick' }],
        enabled: true,
        cooldownSeconds: 0,
      });
      const engine = svc as unknown as { runIntervalAutomations: () => Promise<void> };

      // First evaluation: runs immediately.
      await engine.runIntervalAutomations();
      let runs = await svc.runs(created.id);
      expect(runs).toHaveLength(1);

      // 30 s later — inside the 60 s window: skipped.
      vi.advanceTimersByTime(30_000);
      await engine.runIntervalAutomations();
      runs = await svc.runs(created.id);
      expect(runs).toHaveLength(1);

      // 40 s more (70 s total) — past the window: runs again.
      vi.advanceTimersByTime(40_000);
      await engine.runIntervalAutomations();
      runs = await svc.runs(created.id);
      expect(runs).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns the automation name on run records (P4.3)', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'Named scenario',
        trigger: { type: 'interval', intervalSeconds: 60 },
        actions: [{ type: 'create_alert', message: 'tick' }],
        enabled: true,
        cooldownSeconds: 0,
      },
    });
    expect(created.statusCode).toBe(201);
    const id = (JSON.parse(created.body) as { automation: { id: number } }).automation.id;

    // Trigger one real run through the engine (persists an automation_runs row).
    const svc = (t.app as any).ctx.automation as AutomationService;
    const engine = svc as unknown as { runIntervalAutomations: () => Promise<void> };
    await engine.runIntervalAutomations();

    const runs = await t.app.inject({
      method: 'GET',
      url: `/api/automations/runs?automationId=${id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const runList = (JSON.parse(runs.body) as {
      runs: Array<{ automationId: number; automationName: string; status: string }>;
    }).runs;
    expect(runList.length).toBeGreaterThanOrEqual(1);
    // The UI shows this name in the «Последние запуски» table instead of a bare id.
    expect(runList[0]!.automationName).toBe('Named scenario');
    expect(runList[0]!.automationId).toBe(id);
  });

  it('dry-runs a metric automation without executing actions (P2.7)', async () => {
    const metrics = (t.app as any).ctx.metrics as MetricsService;
    await metrics.ingest(1, [{ name: 'cpu.usage_percent', value: 5, unit: '%' }]);

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/automations',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'Dry run target',
        trigger: { type: 'event', eventType: 'metrics.collected' },
        condition: { type: 'metric', hostId: 1, metric: 'cpu.usage_percent', op: '>', threshold: 90 },
        actions: [{ type: 'create_alert', message: 'high cpu' }],
      },
    });
    expect(created.statusCode).toBe(201);
    const id = (JSON.parse(created.body) as { automation: { id: number } }).automation.id;

    // Condition not met now.
    const notMet = await t.app.inject({
      method: 'POST',
      url: `/api/automations/${id}/test`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(notMet.statusCode).toBe(200);
    expect((JSON.parse(notMet.body) as { conditionMet: boolean }).conditionMet).toBe(false);

    // Condition met now.
    await metrics.ingest(1, [{ name: 'cpu.usage_percent', value: 95, unit: '%' }]);
    const met = await t.app.inject({
      method: 'POST',
      url: `/api/automations/${id}/test`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(met.statusCode).toBe(200);
    expect((JSON.parse(met.body) as { conditionMet: boolean }).conditionMet).toBe(true);

    // The dry-run never executes actions: no runs for this automation.
    const runs = await t.app.inject({
      method: 'GET',
      url: `/api/automations/runs?automationId=${id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const runList = (JSON.parse(runs.body) as { runs: unknown[] }).runs;
    expect(runList).toEqual([]);
  });
});
