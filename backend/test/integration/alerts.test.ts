import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';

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
