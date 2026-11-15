import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, type TestApp } from '../helpers/testApp.js';

describe('auth API', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  it('registers a user', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'alice', password: 'Passw0rd!alice', email: 'alice@example.com' },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as {
      accessToken: string;
      refreshToken: string;
      user: { username: string; role: string };
    };
    expect(body.accessToken).toBeTruthy();
    expect(body.refreshToken).toBeTruthy();
    expect(body.user.username).toBe('alice');
    expect(body.user.role).toBe('viewer');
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
    const body = JSON.parse(res.body) as { accessToken: string; user: { username: string } };
    expect(body.user.username).toBe('alice');
    expect(body.accessToken.split('.').length).toBe(3);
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

  it('rotates refresh tokens (replay protection)', async () => {
    const login = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'Passw0rd!alice' },
    });
    const { refreshToken } = JSON.parse(login.body) as { refreshToken: string };

    const first = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken },
    });
    expect(first.statusCode).toBe(200);
    const rotated = JSON.parse(first.body) as { refreshToken: string };
    expect(rotated.refreshToken).not.toBe(refreshToken);

    // The old token must be dead after rotation.
    const replay = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken },
    });
    expect(replay.statusCode).toBe(401);

    // The new token still works.
    const second = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: rotated.refreshToken },
    });
    expect(second.statusCode).toBe(200);
  });

  it('logs out and revokes the refresh token', async () => {
    const login = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'Passw0rd!alice' },
    });
    const { refreshToken } = JSON.parse(login.body) as { refreshToken: string };

    const logout = await t.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      payload: { refreshToken },
    });
    expect(logout.statusCode).toBe(200);

    const refresh = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken },
    });
    expect(refresh.statusCode).toBe(401);
  });

  it('exposes capabilities', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/auth/capabilities' });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as { registration: boolean }).registration).toBe(true);
  });
});
