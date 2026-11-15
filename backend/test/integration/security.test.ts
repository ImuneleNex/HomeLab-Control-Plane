import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, registerUser, type TestApp, type TestUser } from '../helpers/testApp.js';

describe('API security', () => {
  let t: TestApp;
  let admin: TestUser;
  let viewer: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
    viewer = await registerUser(t.app, 'securviewer');
  });

  afterAll(async () => {
    await t.close();
  });

  it('requires authentication on protected routes', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/devices' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects malformed tokens', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: 'Bearer not.a.jwt' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('denies viewers write access', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { authorization: `Bearer ${viewer.accessToken}` },
      payload: { ip: '192.168.1.10' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('denies operators user management', async () => {
    const op = await registerUser(t.app, 'seurop', 'operator');
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/users',
      headers: { authorization: `Bearer ${op.accessToken}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it('allows operators to manage devices', async () => {
    const op = await registerUser(t.app, 'seurop2', 'operator');
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { authorization: `Bearer ${op.accessToken}` },
      payload: { ip: '192.168.1.11', name: 'op-created' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('validates input with zod', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { ip: '999.1.1.1' },
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as { error: string };
    expect(body.error).toBe('validation_error');
  });

  it('logs audit entries for sensitive actions', async () => {
    await t.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { ip: '192.168.1.77', name: 'audit-test' },
    });
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/audit',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { entries: Array<{ action: string }> };
    expect(body.entries.some((e) => e.action === 'devices.create')).toBe(true);
  });

  it('denies non-admins the audit log', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/audit',
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('login rate limiting', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  it('returns 429 after 5 failed logins per minute', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'ghost', password: 'WrongPass!123' },
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(codes[5]).toBe(429);
  });
});
