import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import {
  createTestApp,
  refreshCookieFrom,
  refreshCookieHeader,
  type TestApp,
} from '../helpers/testApp.js';

function setCookies(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
}

describe('auth API', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  it('registers a user and puts the refresh token only in an HttpOnly cookie', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'alice', password: 'Passw0rd!alice', email: 'alice@example.com' },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as {
      accessToken: string;
      refreshToken?: string;
      user: { username: string; role: string };
    };
    expect(body.accessToken).toBeTruthy();
    expect(body.refreshToken).toBeUndefined();
    expect(body.user.username).toBe('alice');
    expect(body.user.role).toBe('viewer');

    expect(refreshCookieFrom(res)).toBeTruthy();
    const cookie = setCookies(res).find((c) => c.startsWith('hlp_refresh='))!;
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Strict/i);
    expect(cookie).toMatch(/;\s*Path=\/api\/auth/i);
  });

  it('rejects duplicate usernames', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'alice', password: 'Passw0rd!alice' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('logs in with correct credentials', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'Passw0rd!alice' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as {
      accessToken: string;
      refreshToken?: string;
      user: { username: string };
    };
    expect(body.user.username).toBe('alice');
    expect(body.accessToken.split('.').length).toBe(3);
    expect(body.refreshToken).toBeUndefined();
    expect(refreshCookieFrom(res)).toBeTruthy();
  });

  it('rejects wrong passwords', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'WrongPassword1' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns /api/auth/me with a valid token', async () => {
    const login = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'Passw0rd!alice' },
    });
    const { accessToken } = JSON.parse(login.body) as { accessToken: string };
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as { user: { username: string } }).user.username).toBe('alice');
  });

  it('rejects /api/auth/me without a token', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(res.statusCode).toBe(401);
  });

  it('rotates refresh tokens in an HttpOnly cookie (replay protection)', async () => {
    const login = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'Passw0rd!alice' },
    });
    const refreshToken = refreshCookieFrom(login);

    const first = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(refreshToken) },
    });
    expect(first.statusCode).toBe(200);
    const body = JSON.parse(first.body) as { accessToken: string; refreshToken?: string };
    expect(body.accessToken).toBeTruthy();
    expect(body.refreshToken).toBeUndefined();
    const rotated = refreshCookieFrom(first);
    expect(rotated).not.toBe(refreshToken);

    // The old token must be dead after rotation.
    const replay = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(refreshToken) },
    });
    expect(replay.statusCode).toBe(401);

    // That replay revoked the whole token family, so the token issued by the
    // first rotation must be dead too.
    const revokedFamily = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(rotated) },
    });
    expect(revokedFamily.statusCode).toBe(401);
  });

  it('rejects refresh without a cookie', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/auth/refresh' });
    expect(res.statusCode).toBe(401);
  });

  it('logs out, clears the cookie and revokes the refresh token', async () => {
    const login = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'Passw0rd!alice' },
    });
    const refreshToken = refreshCookieFrom(login);

    const logout = await t.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: refreshCookieHeader(refreshToken) },
    });
    expect(logout.statusCode).toBe(200);
    const cleared = setCookies(logout).find((c) => c.startsWith('hlp_refresh='));
    expect(cleared).toBeDefined();
    expect(cleared).toMatch(/Max-Age=0/i);
    expect(cleared).toMatch(/HttpOnly/i);

    const refresh = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(refreshToken) },
    });
    expect(refresh.statusCode).toBe(401);
  });

  it('exposes capabilities', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/auth/capabilities' });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as { registration: boolean }).registration).toBe(true);
  });
});

describe('refresh token families', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  it('a replayed token revokes only its own family, not other sessions', async () => {
    await t.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'familyuser', password: 'Passw0rd!familyuser' },
    });
    const loginA = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'familyuser', password: 'Passw0rd!familyuser' },
    });
    const tokenA = refreshCookieFrom(loginA);
    // Second independent session (separate family).
    const loginB = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'familyuser', password: 'Passw0rd!familyuser' },
    });
    const tokenB = refreshCookieFrom(loginB);

    // Rotate session A once so its original token is a revoked ancestor.
    const rotated = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(tokenA) },
    });
    expect(rotated.statusCode).toBe(200);
    const tokenA2 = refreshCookieFrom(rotated);

    // Replaying the old token A kills family A (including A2)...
    const replay = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(tokenA) },
    });
    expect(replay.statusCode).toBe(401);
    const familyADead = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(tokenA2) },
    });
    expect(familyADead.statusCode).toBe(401);

    // ...but session B's family is untouched.
    const familyB = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(tokenB) },
    });
    expect(familyB.statusCode).toBe(200);
    expect(refreshCookieFrom(familyB)).not.toBe(tokenB);
  });
});
