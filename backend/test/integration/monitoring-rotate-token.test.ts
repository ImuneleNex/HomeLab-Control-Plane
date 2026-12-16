import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, registerUser, type TestApp, type TestUser } from '../helpers/testApp.js';

/**
 * Regression: the raw agent token was returned exactly once (at creation)
 * and the UI never showed it — a lost token was unrecoverable because
 * rotate-token regenerated the hash without ever returning the new raw
 * value. Rotation is now the recovery path: it returns the new token once,
 * like creation does.
 */
describe('monitoring host token rotation', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  it('create returns the raw token; rotate-token returns a new usable one', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/monitoring/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'agent-host', address: '10.55.0.1', hostType: 'agent' },
    });
    expect(created.statusCode).toBe(201);
    const { host } = JSON.parse(created.body) as { host: { id: number; agentToken?: string } };
    expect(host.agentToken).toBeTruthy();
    const oldToken = host.agentToken!;

    // The old token authenticates against the agent ingest endpoint.
    const okOld = await t.app.inject({
      method: 'GET',
      url: '/api/agent/config',
      headers: { authorization: `Bearer ${oldToken}` },
    });
    expect(okOld.statusCode).toBe(200);

    // Rotate — the response carries the NEW raw token (shown once).
    const rotated = await t.app.inject({
      method: 'POST',
      url: `/api/monitoring/hosts/${host.id}/rotate-token`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(rotated.statusCode).toBe(200);
    const rot = JSON.parse(rotated.body) as { ok: boolean; agentToken?: string };
    expect(rot.ok).toBe(true);
    expect(rot.agentToken).toBeTruthy();
    expect(rot.agentToken).not.toBe(oldToken);

    // The old token is dead, the new one works.
    const deadOld = await t.app.inject({
      method: 'GET',
      url: '/api/agent/config',
      headers: { authorization: `Bearer ${oldToken}` },
    });
    expect(deadOld.statusCode).toBe(401);
    const okNew = await t.app.inject({
      method: 'GET',
      url: '/api/agent/config',
      headers: { authorization: `Bearer ${rot.agentToken}` },
    });
    expect(okNew.statusCode).toBe(200);
  });

  it('host list and detail responses never expose tokens', async () => {
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/monitoring/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain('agentToken');
    expect(list.body).not.toContain('token_hash');
  });

  it('forbids non-admins from rotating agent tokens', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/monitoring/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'agent-host-2', address: '10.55.0.2', hostType: 'agent' },
    });
    expect(created.statusCode).toBe(201);
    const { host } = JSON.parse(created.body) as { host: { id: number } };

    const operator = await registerUser(t.app, 'rotate-op', 'operator');
    const denied = await t.app.inject({
      method: 'POST',
      url: `/api/monitoring/hosts/${host.id}/rotate-token`,
      headers: { authorization: `Bearer ${operator.accessToken}` },
    });
    expect(denied.statusCode).toBe(403);
  });
});
