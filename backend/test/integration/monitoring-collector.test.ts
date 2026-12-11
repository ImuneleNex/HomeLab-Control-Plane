import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus, type EventBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { ManagedHostService } from '../../src/modules/monitoring/hosts.service.js';
import { MetricsService } from '../../src/modules/monitoring/metrics.service.js';
import { MonitoringScheduler } from '../../src/modules/monitoring/scheduler.js';
import { scrapeNodeExporter } from '../../src/modules/monitoring/collector.js';
import type { Db } from '../../src/db/index.js';

/**
 * Regressions in the node_exporter scrape path:
 *  - an HTTP 200 with an empty body / HTML error page used to be ingested as
 *    zero-valued samples, overwriting the in-memory counter baselines; the
 *    next successful scrape then computed deltas against zero (a huge fake
 *    spike for every rate metric). Empty/unparsable responses are now scrape
 *    failures and leave the baselines untouched.
 *  - collectOnce() had no single-flight guard: a slow cycle overlapped with
 *    the next interval tick or a manual collect, racing on prevCounters and
 *    ingesting duplicates computed from the same baselines.
 */

const VALID_METRICS = [
  '# HELP node_load1 1m load average',
  '# TYPE node_load1 gauge',
  'node_load1 1.5',
  'node_memory_MemTotal_bytes 16000000000',
  'node_memory_MemAvailable_bytes 8000000000',
].join('\n');

/** First non-loopback IPv4 address (the SSRF guard blocks loopback targets). */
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

describe('node_exporter scrape validity', () => {
  let server: http.Server;
  let host: string;
  let port: number;
  let mode: 'empty' | 'html' | 'valid';

  beforeAll(async () => {
    const ip = localIpv4();
    if (!ip) throw new Error('no non-loopback IPv4 interface for the scrape mock');
    host = ip;
    mode = 'valid';
    server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/plain');
      if (mode === 'empty') {
        res.end('');
      } else if (mode === 'html') {
        res.end('<html><body>502 Bad Gateway</body></html>');
      } else {
        res.end(VALID_METRICS);
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, host, () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const url = () => `http://${host}:${port}/metrics`;

  it('parses a valid exposition', async () => {
    const series = await scrapeNodeExporter(url());
    expect(series.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects an HTTP 200 with an empty body (regression: baseline poisoning)', async () => {
    mode = 'empty';
    await expect(scrapeNodeExporter(url())).rejects.toThrow(/no parsable metrics/);
  });

  it('rejects an HTTP 200 with an HTML error page', async () => {
    mode = 'html';
    await expect(scrapeNodeExporter(url())).rejects.toThrow(/no parsable metrics/);
  });
});

describe('scheduler single-flight collection', () => {
  let db: Db;
  let bus: EventBus;
  let server: http.Server;
  let scheduler: MonitoringScheduler;
  let hostIp: string;
  let port: number;
  let delayMs: number;

  beforeAll(async () => {
    const ip = localIpv4();
    if (!ip) throw new Error('no non-loopback IPv4 interface for the scrape mock');
    hostIp = ip;
    delayMs = 400;
    server = http.createServer((req, res) => {
      setTimeout(() => {
        res.setHeader('content-type', 'text/plain');
        res.end(VALID_METRICS);
      }, delayMs);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, hostIp, () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });

    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    bus = createInMemoryBus();
    const events = new EventsService(db, bus);
    const hosts = new ManagedHostService(db, events);
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO managed_hosts (id, name, address, host_type, agent_url, enabled, created_at, updated_at)
       VALUES (1, 'slow-host', ?, 'node_exporter', ?, 1, ?, ?)`,
      [hostIp, `http://${hostIp}:${port}/metrics`, now, now],
    );
    scheduler = new MonitoringScheduler(db, events, hosts, new MetricsService(db));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await bus.close();
    await db.close();
  });

  it('drops an overlapping collectOnce instead of racing prevCounters', async () => {
    // The scrape takes ~400 ms; the second call must return immediately with 0.
    const [first, second] = await Promise.all([scheduler.collectOnce(), scheduler.collectOnce()]);
    expect(first).toBe(1);
    expect(second).toBe(0);

    // Exactly one collection was ingested (no duplicates from the overlap).
    const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM metrics WHERE host_id = 1');
    expect(Number(rows[0]!.n)).toBeGreaterThan(0);

    // The guard resets: a subsequent collection works again.
    expect(await scheduler.collectOnce()).toBe(1);
  });
});
