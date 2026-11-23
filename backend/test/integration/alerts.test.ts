import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';
import { nullSafeEq } from '../../src/db/index.js';
import type { AlertsService } from '../../src/modules/alerts/alerts.service.js';
import type { MetricsService } from '../../src/modules/monitoring/metrics.service.js';

describe('alerts API', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  it('creates a metric alert rule', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'CPU high',
        severity: 'warning',
        condition: { type: 'metric', hostId: 1, metric: 'cpu.usage_percent', op: '>', threshold: 90 },
      },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as {
      rule: { id: number; condition: { threshold: number }; enabled: boolean };
    };
    expect(body.rule.condition.threshold).toBe(90);
    expect(body.rule.enabled).toBe(true);
  });

  it('rejects invalid conditions', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Bad', condition: { type: 'metric' } },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects bad comparison operators', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Bad op', condition: { type: 'metric', hostId: 1, metric: 'cpu', op: '~=', threshold: 1 } },
    });
    expect(res.statusCode).toBe(400);
  });

  it('creates a webhook channel', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/alerts/channels',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Ops webhook', type: 'webhook', config: { url: 'http://10.0.0.9:9000/hook' } },
    });
    expect(res.statusCode).toBe(201);
    expect((JSON.parse(res.body) as { channel: { type: string } }).channel.type).toBe('webhook');
  });

  it('rejects SSRF webhook channels', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/alerts/channels',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Bad', type: 'webhook', config: { url: 'http://169.254.169.254/latest' } },
    });
    expect(res.statusCode).toBe(400);
  });

  it('lists rules and alerts', async () => {
    const rules = await t.app.inject({
      method: 'GET',
      url: '/api/alerts/rules',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(rules.statusCode).toBe(200);
    expect((JSON.parse(rules.body) as { rules: unknown[] }).rules).toHaveLength(1);

    const alerts = await t.app.inject({
      method: 'GET',
      url: '/api/alerts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(alerts.statusCode).toBe(200);
    expect((JSON.parse(alerts.body) as { alerts: unknown[] }).alerts).toEqual([]);
  });

  it('updates and deletes a rule', async () => {
    const rules = await t.app.inject({
      method: 'GET',
      url: '/api/alerts/rules',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const { rules: list } = JSON.parse(rules.body) as { rules: Array<{ id: number }> };
    const id = list[0]!.id;

    const updated = await t.app.inject({
      method: 'PUT',
      url: `/api/alerts/rules/${id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { enabled: false, severity: 'critical' },
    });
    expect(updated.statusCode).toBe(200);
    expect((JSON.parse(updated.body) as { rule: { enabled: boolean } }).rule.enabled).toBe(false);

    const deleted = await t.app.inject({
      method: 'DELETE',
      url: `/api/alerts/rules/${id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(deleted.statusCode).toBe(200);

    const missing = await t.app.inject({
      method: 'DELETE',
      url: `/api/alerts/rules/${id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('alerts upsert — null-safe source_id (Postgres regression)', () => {
  let t: TestApp;
  let alerts: AlertsService;
  let metrics: MetricsService;

  beforeAll(async () => {
    t = await createTestApp();
    alerts = (t.app as any).ctx.alerts as AlertsService;
    metrics = (t.app as any).ctx.metrics as MetricsService;
  });

  afterAll(async () => {
    await t.close();
  });

  it('evaluateAll creates an alert for a metric rule (non-null source_id)', async () => {
    await metrics.ingest(1, [{ name: 'cpu.usage_percent', value: 95, unit: '%' }]);
    const rule = await alerts.createRule({
      name: 'CPU spike',
      severity: 'warning',
      condition: { type: 'metric', hostId: 1, metric: 'cpu.usage_percent', op: '>', threshold: 90 },
      enabled: true,
      cooldownSeconds: 0,
    });

    // sustainedFor records its start on the first pass; the alert is created
    // only once the condition is seen as sustained on a subsequent pass.
    await alerts.evaluateAll();
    const created = await alerts.evaluateAll();
    const alert = created.find((a) => a.ruleId === rule.id);

    expect(alert).toBeDefined();
    expect(alert?.sourceType).toBe('managed_host');
    expect(alert?.sourceId).toBe(1);
    expect(alert?.severity).toBe('warning');
  });

  it('null-safe predicate matches NULL and non-NULL source_id rows', async () => {
    const rule = await alerts.createRule({
      name: 'Null source rule',
      severity: 'warning',
      condition: { type: 'metric', hostId: 2, metric: 'cpu.usage_percent', op: '>', threshold: 90 },
      enabled: true,
      cooldownSeconds: 0,
    });
    const now = new Date().toISOString();

    // Seed two resolved alerts: one with NULL source_id, one with a value.
    await t.db.execute(
      `INSERT INTO alerts (rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, created_at, updated_at)
       VALUES (?, 'managed_host', NULL, 'null-src', 'warning', 'resolved', ?, ?, ?, ?)`,
      [rule.id, now, now, now, now],
    );
    await t.db.execute(
      `INSERT INTO alerts (rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, created_at, updated_at)
       VALUES (?, 'managed_host', 42, 'num-src', 'warning', 'resolved', ?, ?, ?, ?)`,
      [rule.id, now, now, now, now],
    );

    // NULL branch — the same cooldown predicate the service builds.
    const nullParams: unknown[] = [rule.id, 'managed_host'];
    const nullPred = nullSafeEq(t.driver, 'source_id', null, nullParams);
    const nullRows = await t.db.query<{ id: number }>(
      `SELECT id FROM alerts WHERE rule_id = ? AND source_type = ? AND ${nullPred} AND status = ? ORDER BY id DESC LIMIT 1`,
      [...nullParams, 'resolved'],
    );
    expect(nullRows).toHaveLength(1);

    // Non-NULL branch.
    const numParams: unknown[] = [rule.id, 'managed_host'];
    const numPred = nullSafeEq(t.driver, 'source_id', 42, numParams);
    const numRows = await t.db.query<{ id: number }>(
      `SELECT id FROM alerts WHERE rule_id = ? AND source_type = ? AND ${numPred} AND status = ? ORDER BY id DESC LIMIT 1`,
      [...numParams, 'resolved'],
    );
    expect(numRows).toHaveLength(1);
  });
});
