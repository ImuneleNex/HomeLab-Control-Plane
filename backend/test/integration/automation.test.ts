import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';

describe('automation API', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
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
});
