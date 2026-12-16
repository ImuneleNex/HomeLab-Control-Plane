import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import { safeFetch, type DnsResolver } from '../../src/security/ssrf.js';

/**
 * Outbound requests must use the exact addresses validated by the SSRF guard
 * (DNS pinning), never a fresh lookup at connect time, and must not follow
 * redirects to an unvalidated target.
 */
describe('safeFetch (DNS-pinned outbound HTTP)', () => {
  let server: http.Server;
  let host: string;
  let port: number;
  let lastHost: string | undefined;

  beforeAll(async () => {
    const ip = Object.values(os.networkInterfaces())
      .flatMap((list) => list ?? [])
      .find((n) => n.family === 'IPv4' && !n.internal && !n.address.startsWith('169.254.'))?.address;
    if (!ip) throw new Error('no non-loopback IPv4 interface for the safeFetch mock');
    host = ip;
    server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
        return;
      }
      if (req.url === '/hang') return; // never answer
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        lastHost = req.headers.host;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            host: req.headers.host,
            method: req.method,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, host, () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const resolveTo = (address: string): DnsResolver => async () => [{ address, family: 4 }];

  it('connects to the validated IP while preserving the Host header', async () => {
    const res = await safeFetch(
      `http://pinned.invalid:${port}/echo`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
      },
      resolveTo(host),
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { host: string; method: string; body: string };
    expect(data.host).toBe(`pinned.invalid:${port}`);
    expect(data.method).toBe('POST');
    expect(data.body).toBe('{"ok":true}');
    expect(lastHost).toBe(`pinned.invalid:${port}`);
  });

  it('rejects a hostname if any resolved address is blocked', async () => {
    const mixed: DnsResolver = async () => [
      { address: host, family: 4 },
      { address: '169.254.169.254', family: 4 },
    ];
    await expect(safeFetch('http://rebind.invalid/', {}, mixed)).rejects.toThrow(/unsafe outbound url/);
    await expect(safeFetch('http://rebind.invalid/', {}, resolveTo('127.0.0.1'))).rejects.toThrow(/unsafe outbound url/);
  });

  it('blocks loopback literals before connecting', async () => {
    await expect(safeFetch(`http://127.0.0.1:${port}/echo`)).rejects.toThrow(/unsafe outbound url/);
  });

  it('does not follow redirects to an unvalidated target', async () => {
    const res = await safeFetch(`http://pinned.invalid:${port}/redirect`, {}, resolveTo(host));
    expect(res.status).toBe(302);
    expect(res.ok).toBe(false);
    await res.body?.cancel().catch(() => {});
  });

  it('honours the abort signal on a hung target', async () => {
    const controller = new AbortController();
    const pending = safeFetch(`http://pinned.invalid:${port}/hang`, { signal: controller.signal }, resolveTo(host));
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow();
  });
});
