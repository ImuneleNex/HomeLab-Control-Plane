import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import { createTestApp, loginAsAdmin, registerUser, type TestApp, type TestUser } from '../helpers/testApp.js';

/**
 * Docker Engine API mock: a minimal HTTP server that speaks enough of the
 * Docker Remote API for dockerode to connect to it over TCP.
 */
function createMockDocker(): Promise<{ server: http.Server; host: string; port: number }> {
  const host = localIpv4();
  if (!host) throw new Error('no non-loopback IPv4 interface for the mock docker server');

  // Captured log query parameters — dockerode forwards `since`/`timestamps`
  // here, and the P2.4 test asserts they actually reach the engine API.
  const captured = { logQueries: [] as Array<{ since?: string; timestamps?: string }> };

  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const url = req.url ?? '';
    if (url === '/_ping') {
      res.end('OK');
      return;
    }
    if (url === '/version') {
      res.end(JSON.stringify({ Version: '26.1.5', ApiVersion: '1.45', Os: 'linux', Arch: 'amd64' }));
      return;
    }
    if (url === '/info') {
      res.end(
        JSON.stringify({
          Name: 'mock-host',
          ServerVersion: '26.1.5',
          OperatingSystem: 'Debian GNU/Linux',
          OSType: 'linux',
          Architecture: 'x86_64',
          NCPU: 4,
          MemTotal: 16777216000,
          Images: 2,
          Containers: 3,
          ContainersRunning: 2,
          Driver: 'overlay2',
        }),
      );
      return;
    }
    if (url.startsWith('/containers/json')) {
      res.end(
        JSON.stringify([
          {
            Id: 'abc123def456',
            Names: ['/nginx'],
            Image: 'nginx:latest',
            State: 'running',
            Status: 'Up 2 hours',
            Created: 1700000000,
            Ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }],
            Labels: {},
            RestartCount: 0,
          },
        ]),
      );
      return;
    }
    const logsMatch = url.match(/^\/containers\/[^/]+\/logs\?(.*)$/);
    if (logsMatch) {
      const q = Object.fromEntries(new URLSearchParams(logsMatch[1]));
      captured.logQueries.push({ since: q.since, timestamps: q.timestamps });
      // docker logs endpoint returns a raw multiplexed stream; an empty
      // stream is a valid (empty) response.
      res.end('');
      return;
    }
    res.end('{}');
  });

  return new Promise((resolve) => {
    server.listen(0, host, () => {
      const port = (server.address() as { port: number }).port;
      resolve({ server, host, port, logQueries: captured.logQueries });
    });
  });
}

/** First non-loopback IPv4 address that is not link-local. */
function localIpv4(): string | undefined {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        return net.address;
      }
    }
  }
  return undefined;
}

describe('docker hosts API', () => {
  let t: TestApp;
  let admin: TestUser;
  let mock: { server: http.Server; host: string; port: number; logQueries: Array<{ since?: string; timestamps?: string }> };
  let hostId: number;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
    mock = await createMockDocker();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    await t.close();
  });

  it('creates a docker host', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Main', host: mock.host, port: mock.port, protocol: 'tcp' },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { host: { id: number; name: string } };
    hostId = body.host.id;
    expect(body.host.name).toBe('Main');
  });

  it('lists docker hosts', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { hosts: unknown[] };
    expect(body.hosts).toHaveLength(1);
  });

  it('tests the connection against the mock engine', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/docker/hosts/${hostId}/test`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { ok: boolean; version?: string };
    expect(body.ok).toBe(true);
    expect(body.version).toContain('26.1.5');
  });

  it('lists containers', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/docker/hosts/${hostId}/containers`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { containers: Array<{ name: string; image: string }> };
    expect(body.containers).toHaveLength(1);
    expect(body.containers[0]!.name).toBe('nginx');
    expect(body.containers[0]!.image).toBe('nginx:latest');
  });

  it('returns engine info', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/docker/hosts/${hostId}/info`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { info: { cpus: number; memoryBytes: number; containers: number } };
    expect(body.info.cpus).toBe(4);
    expect(body.info.memoryBytes).toBe(16777216000);
    expect(body.info.containers).toBe(3);
  });

  it('blocks SSRF targets on host creation', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Metadata', host: '169.254.169.254', port: 80 },
    });
    expect(res.statusCode).toBe(400);
  });

  it('denies viewers docker host management', async () => {
    const viewer = await registerUser(t.app, 'dockerviewer');
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${viewer.accessToken}` },
      payload: { name: 'Nope', host: mock.host, port: mock.port },
    });
    expect(res.statusCode).toBe(403);
  });

  it('rejects container ids with path traversal (P1.5)', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/docker/hosts/${hostId}/containers/..%2F..%2Fetc%2Fpasswd`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as { error: string };
    expect(body.error).toBe('validation_error');
  });

  it('accepts a valid hex container id (P1.5)', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/docker/hosts/${hostId}/containers/abc123def456`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a socket path containing .. segments (P1.5)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Traversal', host: '../../etc/passwd', protocol: 'socket' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('accepts an absolute socket path (P1.5)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Local', host: '/var/run/docker.sock', protocol: 'socket' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('forwards since and timestamps to the docker logs API (P2.4)', async () => {
    const before = mock.logQueries.length;
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/docker/hosts/${hostId}/containers/abc123def456/logs?since=1700000000&timestamps=true`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const query = mock.logQueries.at(-1);
    expect(query).toBeDefined();
    expect(query!.since).toBe('1700000000');
    expect(query!.timestamps).toBe('true');
    expect(mock.logQueries.length).toBe(before + 1);
  });

  it('defaults timestamps to false when omitted (P2.4)', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/docker/hosts/${hostId}/containers/abc123def456/logs`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const query = mock.logQueries.at(-1);
    expect(query).toBeDefined();
    expect(query!.timestamps).toBe('false');

    // Explicit "false" must stay false (z.coerce.boolean treated it as true).
    const explicit = await t.app.inject({
      method: 'GET',
      url: `/api/docker/hosts/${hostId}/containers/abc123def456/logs?timestamps=false`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(explicit.statusCode).toBe(200);
    expect(mock.logQueries.at(-1)!.timestamps).toBe('false');

    // Garbage booleans are rejected instead of silently coerced.
    const bad = await t.app.inject({
      method: 'GET',
      url: `/api/docker/hosts/${hostId}/containers/abc123def456/logs?timestamps=maybe`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('defaults tlsRejectUnauthorized to true and allows opt-out (P1.5)', async () => {
    const strict = await t.app.inject({
      method: 'POST',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'TLSStrict', host: '192.168.1.10', port: 2376, protocol: 'tls' },
    });
    expect(strict.statusCode).toBe(201);
    expect((JSON.parse(strict.body) as { host: { tlsRejectUnauthorized: boolean } }).host.tlsRejectUnauthorized).toBe(true);

    const lax = await t.app.inject({
      method: 'POST',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: {
        name: 'TLSLax',
        host: '192.168.1.11',
        port: 2376,
        protocol: 'tls',
        tlsRejectUnauthorized: false,
      },
    });
    expect(lax.statusCode).toBe(201);
    expect((JSON.parse(lax.body) as { host: { tlsRejectUnauthorized: boolean } }).host.tlsRejectUnauthorized).toBe(false);
  });

  it('denies operators docker host management', async () => {
    const op = await registerUser(t.app, 'dockerop', 'operator');
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/docker/hosts',
      headers: { authorization: `Bearer ${op.accessToken}` },
      payload: { name: 'Nope', host: mock.host, port: mock.port },
    });
    expect(res.statusCode).toBe(403);
  });
});
