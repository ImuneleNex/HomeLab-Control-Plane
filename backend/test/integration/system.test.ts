import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';

describe('system API (P2.13)', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  const headers = () => ({ authorization: `Bearer ${admin.accessToken}` });

  it('reports the real package version and git revision instead of a hardcoded string', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/system/info',
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { version: string; revision: string };
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
    expect(body.version).toBe(pkg.version);
    expect(typeof body.revision).toBe('string');
  });
});
