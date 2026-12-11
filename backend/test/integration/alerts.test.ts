import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { createTestApp, ensureManagedHost, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';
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

  it('acknowledges an open alert and records the actor (P2.5)', async () => {
    // The actor's user id comes from the users API (TestUser has no id).
    const me = await t.app.inject({
      method: 'GET',
      url: '/api/users',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(me.statusCode).toBe(200);
    const users = (JSON.parse(me.body) as { users: Array<{ id: number; username: string }> }).users;
    const adminUser = users.find((u) => u.username === 'admin');
    expect(adminUser).toBeDefined();

    // Seed an open alert directly.
    const now = new Date().toISOString();
    await t.db.execute(
      `INSERT INTO alerts (rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, created_at, updated_at)
       VALUES (NULL, 'manual', NULL, 'ack me', 'warning', 'open', ?, ?, ?, ?)`,
      [now, now, now, now],
    );
    const rows = await t.db.query<{ id: number }>('SELECT id FROM alerts ORDER BY id DESC LIMIT 1');
    const alertId = Number(rows[0]!.id);

    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/alerts/${alertId}/acknowledge`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as {
      alert: { status: string; acknowledgedBy: number | null; acknowledgedAt: string | null };
    };
    expect(body.alert.status).toBe('acknowledged');
    expect(body.alert.acknowledgedBy).toBe(adminUser!.id);
    expect(body.alert.acknowledgedAt).toBeTruthy();
  });

  it('does not overwrite an acknowledged alert with a second acknowledge (P2.5)', async () => {
    const rows = await t.db.query<{ id: number; acknowledged_at: string }>(
      "SELECT id, acknowledged_at FROM alerts WHERE status = 'acknowledged' ORDER BY id DESC LIMIT 1",
    );
    expect(rows).toHaveLength(1);
    const alertId = Number(rows[0]!.id);

    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/alerts/${alertId}/acknowledge`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { alert: { status: string; acknowledgedAt: string } };
    expect(body.alert.status).toBe('acknowledged');
    // The original acknowledgment timestamp is preserved.
    expect(body.alert.acknowledgedAt).toBe(String(rows[0]!.acknowledged_at));
  });
});

describe('alerts upsert — null-safe source_id (Postgres regression)', () => {
  let t: TestApp;
  let alerts: AlertsService;
  let metrics: MetricsService;

  beforeAll(async () => {
    t = await createTestApp();
    // P2.18: metrics.host_id is FK'd to managed_hosts — seed the row the
    // suite ingests against (host id 1).
    await ensureManagedHost(t.db, 1);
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
    // Since migration 008 source_id is TEXT (polymorphic: numeric ids and
    // docker hex ids), so values are bound as strings.
    await t.db.execute(
      `INSERT INTO alerts (rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, created_at, updated_at)
       VALUES (?, 'managed_host', NULL, 'null-src', 'warning', 'resolved', ?, ?, ?, ?)`,
      [rule.id, now, now, now, now],
    );
    await t.db.execute(
      `INSERT INTO alerts (rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, created_at, updated_at)
       VALUES (?, 'managed_host', ?, 'num-src', 'warning', 'resolved', ?, ?, ?, ?)`,
      [rule.id, '42', now, now, now, now],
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
    const numPred = nullSafeEq(t.driver, 'source_id', '42', numParams);
    const numRows = await t.db.query<{ id: number }>(
      `SELECT id FROM alerts WHERE rule_id = ? AND source_type = ? AND ${numPred} AND status = ? ORDER BY id DESC LIMIT 1`,
      [...numParams, 'resolved'],
    );
    expect(numRows).toHaveLength(1);
  });

  it('throttles and later records alert occurrences (P2.5)', async () => {
    vi.useFakeTimers();
    try {
      await metrics.ingest(1, [{ name: 'cpu.usage_percent', value: 95, unit: '%' }]);
      const rule = await alerts.createRule({
        name: 'CPU throttle',
        severity: 'warning',
        condition: { type: 'metric', hostId: 1, metric: 'cpu.usage_percent', op: '>', threshold: 90 },
        enabled: true,
        cooldownSeconds: 0,
        throttleSeconds: 60,
      });

      // sustainedFor: pass 1 records the start, pass 2 creates the alert.
      await alerts.evaluateAll();
      const created = await alerts.evaluateAll();
      const alert = created.find((a) => a.ruleId === rule.id);
      expect(alert).toBeDefined();
      expect(alert!.occurrenceCount).toBe(1);
      const lastAt = alert!.lastOccurredAt;

      // Within the 60 s throttle window the occurrence must NOT be bumped.
      await alerts.evaluateAll(); // sustain start
      await alerts.evaluateAll(); // would bump, but throttled
      const throttled = await alerts.getAlert(alert!.id);
      expect(throttled?.occurrenceCount).toBe(1);
      expect(throttled?.lastOccurredAt).toBe(lastAt);

      // Once the window expires, the occurrence is recorded again.
      vi.advanceTimersByTime(61_000);
      await alerts.evaluateAll(); // sustain start
      await alerts.evaluateAll(); // bump allowed
      const bumped = await alerts.getAlert(alert!.id);
      expect(bumped?.occurrenceCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exposes the notification delivery log that notifyChannels writes (P2.19)', async () => {
    const channel = await alerts.createChannel({
      name: 'log-webhook',
      type: 'webhook',
      config: { url: 'http://10.0.0.9:9000/hook' },
    });
    const now = new Date().toISOString();
    const alertRows = await t.db.query<{ id: number }>(
      `INSERT INTO alerts (source_type, message, severity, status, first_occurred_at, last_occurred_at, created_at, updated_at)
       VALUES ('manual', 'delivery test', 'warning', 'open', ?, ?, ?, ?) RETURNING id`,
      [now, now, now, now],
    );
    const alertId = Number(alertRows[0]!.id);
    // A successful delivery (sent_at set, no error)…
    await t.db.execute(
      `INSERT INTO notifications (alert_id, channel_id, status, sent_at) VALUES (?, ?, 'sent', ?)`,
      [alertId, channel.id, now],
    );
    // …and a failed one (error text, no sent_at).
    await t.db.execute(
      `INSERT INTO notifications (alert_id, channel_id, status, error) VALUES (?, ?, 'failed', 'timeout')`,
      [alertId, channel.id],
    );

    const log = await alerts.listNotifications(10, 0);
    expect(log).toHaveLength(2);
    expect(log[0]!.channelName).toBe('log-webhook');
    expect(log[0]!.channelType).toBe('webhook');
    expect(log[0]!.alertMessage).toBe('delivery test');
    const failed = log.find((n) => n.status === 'failed');
    expect(failed?.error).toBe('timeout');
    expect(failed?.sentAt).toBeNull();
  });
});

describe('notification delivery timeouts (P2.16)', () => {
  let t: TestApp;
  let alerts: AlertsService;

  beforeAll(async () => {
    t = await createTestApp();
    alerts = (t.app as any).ctx.alerts as AlertsService;
  });

  afterAll(async () => {
    await t.close();
  });

  it('passes an abort signal to webhook fetch calls', async () => {
    const channel = await alerts.createChannel({
      name: 'wired-webhook',
      type: 'webhook',
      config: { url: 'http://10.0.0.9:9000/hook' },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return Promise.resolve({ ok: true } as Response);
      },
    );
    try {
      await alerts.sendToChannel(channel, { title: 't', severity: 'warning', message: 'm' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('aborts a webhook delivery that never answers', async () => {
    const channel = await alerts.createChannel({
      name: 'hung-webhook',
      type: 'webhook',
      config: { url: 'http://10.0.0.9:9000/hook' },
    });
    // A fetch that never settles on its own — it rejects only when the
    // AbortSignal fires, mirroring how node-fetch/undici propagate aborts.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        }),
    );
    try {
      const started = Date.now();
      await expect(
        alerts.sendToChannel(channel, { title: 't', severity: 'warning', message: 'm' }),
      ).rejects.toThrow();
      // The 5 s timeout fired — the caller was not hung forever.
      expect(Date.now() - started).toBeGreaterThanOrEqual(4500);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
