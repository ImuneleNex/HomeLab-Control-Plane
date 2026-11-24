import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, registerUser, type TestApp, type TestUser } from '../helpers/testApp.js';

describe('users API', () => {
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
    const users = (JSON.parse(res.body) as { users: Array<{ id: number; username: string; role: string }> }).users;
    const u = users.find((x) => x.username === username);
    expect(u).toBeDefined();
    return u!.id;
  }

  it('allows email-only edits of a deactivated admin by another admin (P2.2)', async () => {
    // Second admin, then deactivate it directly (DB) so the seeded `admin` is
    // the only ACTIVE admin. Editing the deactivated admin's email must NOT 409:
    // the role is not changing and the account is not being deactivated.
    await registerUser(t.app, 'p2email', 'admin');
    await t.app.db.execute("UPDATE users SET is_active = 0 WHERE username = 'p2email'");

    const target = await userIdFor('p2email');
    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/users/${target}`,
      headers: adminAuth(),
      payload: { email: 'p2email@example.com' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('still blocks demoting the only active admin (P2.2)', async () => {
    // Register a fresh admin and deactivate the seeded `admin` directly, so the
    // new account is the ONLY active admin. A different actor (the new admin)
    // trying to demote the deactivated `admin` must still get 409.
    const actor = await registerUser(t.app, 'p2demote', 'admin');
    await t.app.db.execute("UPDATE users SET is_active = 0 WHERE username = 'admin'");

    const actorLogin = await t.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'p2demote', password: actor.password },
    });
    expect(actorLogin.statusCode).toBe(200);
    const actorBody = JSON.parse(actorLogin.body) as { accessToken: string };

    const target = await userIdFor('admin');
    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/users/${target}`,
      headers: { authorization: `Bearer ${actorBody.accessToken}` },
      payload: { role: 'viewer' },
    });
    expect(res.statusCode).toBe(409);
  });
});
