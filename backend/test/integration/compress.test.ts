import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';

/**
 * P3.3: large JSON responses must be compressed transparently — a regression
 * in the onSend hook would either skip compression entirely (no
 * Content-Encoding) or return a mangled body that fails to decompress.
 */
describe('response compression (P3.3)', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
    // Seed 40 devices so GET /api/topology returns a payload far above the
    // 1 KB compression threshold. P3.2: GET is read-only, so the devices are
    // reconciled into nodes once via the explicit sync endpoint.
    const now = new Date().toISOString();
    for (let i = 1; i <= 40; i++) {
      await t.db.execute(
        `INSERT INTO devices (name, ip, hostname, vendor, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [`dev-${i}`, `10.60.0.${i}`, `dev-${i}`, 'TestVendor', now, now],
      );
    }
    const sync = await t.app.inject({
      method: 'POST',
      url: '/api/topology/sync',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(sync.statusCode).toBe(200);
    expect((JSON.parse(sync.body) as { created: number }).created).toBe(40);
  });

  afterAll(async () => {
    await t.close();
  });

  const auth = () => ({ authorization: `Bearer ${admin.accessToken}` });

  it('gzip-compresses large JSON responses', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/topology',
      headers: { ...auth(), 'accept-encoding': 'gzip' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    const body = JSON.parse(gunzipSync(res.rawPayload).toString('utf8')) as { nodes: unknown[] };
    expect(body.nodes.length).toBe(40);
    // Content-Length must match the compressed payload (not the original).
    expect(Number(res.headers['content-length'])).toBe(res.rawPayload.length);
  });

  it('prefers brotli when the client advertises it', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/topology',
      headers: { ...auth(), 'accept-encoding': 'br, gzip' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    const body = JSON.parse(brotliDecompressSync(res.rawPayload).toString('utf8')) as { nodes: unknown[] };
    expect(body.nodes.length).toBe(40);
  });

  it('serves identity when the client does not ask for compression', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/topology', headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    const body = JSON.parse(res.body) as { nodes: unknown[] };
    expect(body.nodes.length).toBe(40);
  });

  it('does not compress tiny responses', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
  });

  it('advertises Vary: Accept-Encoding on compressible responses', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/topology', headers: auth() });
    expect(String(res.headers.vary ?? '')).toContain('Accept-Encoding');
  });
});
