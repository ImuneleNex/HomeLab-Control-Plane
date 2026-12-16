import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import {
  createTestApp,
  loginAsAdmin,
  refreshCookieHeader,
  registerUser,
  type TestApp,
  type TestUser,
} from '../helpers/testApp.js';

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

  it('records the real client IP despite a forged X-Forwarded-For (P1.1)', async () => {
    await t.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'x-forwarded-for': '203.0.113.99',
      },
      remoteAddress: '127.0.0.1',
      payload: { ip: '192.168.1.78', name: 'xff-test' },
    });
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/audit',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const body = JSON.parse(res.body) as {
      entries: Array<{ action: string; ip: string; details: Record<string, unknown> }>;
    };
    const entry = body.entries.find(
      (e) => e.action === 'devices.create' && e.details?.ip === '192.168.1.78',
    );
    expect(entry).toBeDefined();
    expect(entry!.ip).toBe('127.0.0.1');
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

describe('P1 sensitive-route rate limiting', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  const auth = () => ({ authorization: `Bearer ${admin.accessToken}` });

  it('throttles auth/refresh (P1.2)', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 31; i++) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        headers: { cookie: refreshCookieHeader('bogus-refresh-token-0000') },
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 30).every((c) => c === 401)).toBe(true);
    expect(codes[30]).toBe(429);
  });

  it('throttles auth/logout (P1.2)', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 31; i++) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie: refreshCookieHeader('bogus-refresh-token-0001') },
      });
      codes.push(res.statusCode);
    }
    expect(codes[30]).toBe(429);
  });

  it('throttles POST /api/discovery/scan (P1.2)', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/discovery/scan',
        headers: auth(),
        payload: { subnets: ['not-a-cidr'] },
      });
      codes.push(res.statusCode);
    }
    expect(codes[10]).toBe(429);
  });

  it('throttles POST /api/topology/discover-links (P1.2)', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/topology/discover-links',
        headers: auth(),
      });
      codes.push(res.statusCode);
    }
    expect(codes[10]).toBe(429);
  });

  it('throttles POST /api/agent/metrics per token (P1.2)', async () => {
    const codes: number[] = [];
    const token = 'Bearer leaked-agent-token-0000';
    for (let i = 0; i < 61; i++) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/agent/metrics',
        headers: { authorization: token },
        payload: { metrics: [{ name: 'cpu', value: 1 }] },
      });
      codes.push(res.statusCode);
    }
    expect(codes[60]).toBe(429);
  });

  it('throttles POST /api/agent/events per token (P1.2)', async () => {
    const codes: number[] = [];
    const token = 'Bearer leaked-agent-token-0001';
    for (let i = 0; i < 31; i++) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/api/agent/events',
        headers: { authorization: token },
        payload: { type: 'disk.full', message: 'disk is full' },
      });
      codes.push(res.statusCode);
    }
    expect(codes[30]).toBe(429);
  });
});

describe('P1 access-token revocation', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  it('rejects a deactivated user despite a valid access token (P1.3)', async () => {
    const user = await registerUser(t.app, 'p1deact');
    await t.app.db.execute('UPDATE users SET is_active = 0 WHERE username = ?', ['p1deact']);

    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('logout invalidates outstanding access tokens (P1.3)', async () => {
    const user = await registerUser(t.app, 'p1logout');

    const before = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    expect(before.statusCode).toBe(200);

    const logout = await t.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: refreshCookieHeader(user.refreshToken) },
    });
    expect(logout.statusCode).toBe(200);

    const after = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    expect(after.statusCode).toBe(401);
  });

  it('a fresh login works after logout (P1.3)', async () => {
    const user = await registerUser(t.app, 'p1relog');
    await t.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: refreshCookieHeader(user.refreshToken) },
    });
    const relog = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'p1relog', password: user.password },
    });
    expect(relog.statusCode).toBe(200);
    const body = JSON.parse(relog.body) as { accessToken: string };
    expect(body.accessToken).toBeTruthy();

    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${body.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
  });
});
