import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import {
  createTestApp,
  loginAsAdmin,
  refreshCookieHeader,
  registerUser,
  type TestApp,
  type TestUser,
} from '../helpers/testApp.js';

/**
 * Regression: the session cache (30 s TTL) was only invalidated on logout.
 * Deactivating a user, demoting a role or deleting an account left the cached
 * session alive for up to 30 s — the target kept full access with the old
 * role/active flag, contradicting the P1.3 promise that deactivation is
 * immediate. users.routes now invalidates the cached session on update/delete.
 */
describe('user changes invalidate sessions immediately', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  const adminAuth = () => ({ authorization: `Bearer ${admin.accessToken}` });

  async function userIdFor(username: string): Promise<number> {
    const res = await t.app.inject({ method: 'GET', url: '/api/users', headers: adminAuth() });
    expect(res.statusCode).toBe(200);
    const users = (JSON.parse(res.body) as { users: Array<{ id: number; username: string }> }).users;
    const u = users.find((x) => x.username === username);
    expect(u).toBeDefined();
    return u!.id;
  }

  it('a deactivated user is rejected on their very next request', async () => {
    const user = await registerUser(t.app, 'sess-deact');

    // Sanity: the session works before deactivation.
    const me1 = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    expect(me1.statusCode).toBe(200);

    const id = await userIdFor('sess-deact');
    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/users/${id}`,
      headers: adminAuth(),
      payload: { isActive: false },
    });
    expect(res.statusCode).toBe(200);

    // Immediately after: the same access token must be rejected (before the
    // fix the cached session kept it working for up to 30 s).
    const me2 = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    expect(me2.statusCode).toBe(401);
  });

  it('a demoted admin loses admin rights on their very next request', async () => {
    const secondAdmin = await registerUser(t.app, 'sess-demote', 'admin');

    // Sanity: the second admin can manage users.
    const ok = await t.app.inject({
      method: 'GET',
      url: '/api/users',
      headers: { authorization: `Bearer ${secondAdmin.accessToken}` },
    });
    expect(ok.statusCode).toBe(200);

    const id = await userIdFor('sess-demote');
    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/users/${id}`,
      headers: adminAuth(),
      payload: { role: 'viewer' },
    });
    expect(res.statusCode).toBe(200);

    // Immediately after: users:manage must be denied (cached role was 'admin').
    const denied = await t.app.inject({
      method: 'GET',
      url: '/api/users',
      headers: { authorization: `Bearer ${secondAdmin.accessToken}` },
    });
    expect(denied.statusCode).toBe(403);
  });

  it('a password change revokes access and refresh tokens immediately', async () => {
    const user = await registerUser(t.app, 'sess-passwd');
    const id = await userIdFor('sess-passwd');

    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/users/${id}`,
      headers: adminAuth(),
      payload: { password: 'NewPassw0rd!changed' },
    });
    expect(res.statusCode).toBe(200);

    const me = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    expect(me.statusCode).toBe(401);

    const refresh = await t.app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      headers: { cookie: refreshCookieHeader(user.refreshToken) },
    });
    expect(refresh.statusCode).toBe(401);

    // Old tokens are dead, but the account still exists with the new hash.
    const rows = await t.app.db.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = ?',
      [id],
    );
    expect(rows[0]!.password_hash).not.toContain('NewPassw0rd!changed');
  });

  it('blocks an admin from demoting or deactivating themselves as the last active admin', async () => {
    const id = await userIdFor('admin');
    for (const payload of [{ role: 'viewer' }, { isActive: false }]) {
      const res = await t.app.inject({
        method: 'PUT',
        url: `/api/users/${id}`,
        headers: adminAuth(),
        payload,
      });
      expect(res.statusCode).toBe(409);
    }
    // The admin still has access.
    const me = await t.app.inject({
      method: 'GET',
      url: '/api/users',
      headers: adminAuth(),
    });
    expect(me.statusCode).toBe(200);
  });

  it('a deleted user is rejected on their very next request', async () => {
    const user = await registerUser(t.app, 'sess-delete');

    const me1 = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    expect(me1.statusCode).toBe(200);

    const id = await userIdFor('sess-delete');
    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/users/${id}`,
      headers: adminAuth(),
    });
    expect(res.statusCode).toBe(200);

    const me2 = await t.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    expect(me2.statusCode).toBe(401);
  });
});
