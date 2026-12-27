import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { NetworkScanner, type DiscoveryDeps } from '../../discovery/scanner.js';
import { DevicesService } from '../devices/devices.service.js';
import { auditRequest, authUser } from '../../plugins/auth.js';
import { getConfig, subnets } from '../../config.js';
import { nowIso } from '../../db/index.js';
import { logger } from '../../logger.js';
import { CACHE_KEYS } from '../../cache/responseCache.js';

// Each octet 0-255 (rejects e.g. 999.1.1.1/24); prefix 16-30.
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const SCAN_SUBNET_RE = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}\\/(?:1[6-9]|2\\d|30)$`);

const scanSchema = z.object({
  // ping-based scanning supports /16–/30 (see discovery/ping.ts); reject /31,
  // /32 and anything larger than /16 up front so the scanner never fails
  // mid-run — and a /8 request can't allocate 16.7M hosts (P2.23).
  subnets: z
    .array(z.string().regex(SCAN_SUBNET_RE))
    .min(1)
    .max(10)
    .optional(),
  snmp: z.boolean().optional(),
});

export async function discoveryRoutes(app: FastifyInstance): Promise<void> {
  // P2.14: SNMP settings come from the validated config, never process.env.
  const cfg = getConfig();
  const deps: DiscoveryDeps = {
    snmp: {
      enabled: Boolean(cfg.SNMP_COMMUNITY),
      community: cfg.SNMP_COMMUNITY || 'public',
    },
    scanBinary: cfg.SCAN_BINARY || undefined,
  };
  const scanner = new NetworkScanner(deps);
  const devices = new DevicesService(app.db, app.ctx.events);

  app.get(
    '/api/discovery/capabilities',
    { preHandler: app.requirePerm('devices:read') },
    async (request, reply) => reply.send(await scanner.capabilities()),
  );

  app.post(
    '/api/discovery/scan',
    // Heavy, network-touching operation: throttle per client (P1.2).
    { preHandler: app.requirePerm('discovery:run'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = scanSchema.parse(request.body ?? {});
      const targets = body.subnets ?? subnets();
      const cfg = getConfig();
      const user = authUser(request);
      const runId = await startScan(app, targets, body.snmp ?? false, user.id);
      await auditRequest(app, request, 'discovery.scan', 'discovery', runId, { subnets: targets });
      return reply.code(202).send({ runId, status: 'running', subnets: targets });
    },
  );

  app.get('/api/discovery/runs', { preHandler: app.requirePerm('devices:read') }, async (request, reply) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }).parse(request.query);
    const rows = await app.db.query<{
      id: number; subnet: string; started_at: string; finished_at: string | null;
      status: string; found_count: number; error: string; created_by: number | null;
    }>('SELECT id, subnet, started_at, finished_at, status, found_count, error, created_by FROM discovery_runs ORDER BY id DESC LIMIT ?', [q.limit]);
    return reply.send({
      runs: rows.map((r) => ({
        id: Number(r.id), subnet: r.subnet, startedAt: r.started_at, finishedAt: r.finished_at,
        status: r.status, foundCount: Number(r.found_count), error: r.error, createdBy: r.created_by,
      })),
    });
  });

  app.post('/api/discovery/watchdog', { preHandler: app.requirePerm('discovery:run') }, async (request, reply) => {
    const user = authUser(request);
    app.ctx.watchdog?.runNow().catch((err) => logger.error(err, 'manual watchdog run failed'));
    await auditRequest(app, request, 'discovery.watchdog', 'discovery');
    return reply.send({ ok: true, startedAt: nowIso() });
  });
}

async function startScan(app: FastifyInstance, subnets: string[], withSnmp: boolean, byUserId: number): Promise<number> {
  const now = nowIso();
  const rows = await app.db.query<{ id: number }>(
    'INSERT INTO discovery_runs (subnet, started_at, status, created_by) VALUES (?, ?, ?, ?) RETURNING id',
    [subnets.join(','), now, 'running', byUserId],
  );
  const runId = Number(rows[0]?.id);
  // Fire and forget: scans run in background, updates are streamed via events.
  void (async () => {
    const scanner = new NetworkScanner({
      snmp: { enabled: withSnmp, community: getConfig().SNMP_COMMUNITY || 'public' },
      scanBinary: getConfig().SCAN_BINARY || undefined,
    });
    try {
      const cfg = getConfig();
      const found = await scanner.scanSubnets(subnets, {
        timeoutMs: cfg.DISCOVERY_PING_TIMEOUT_MS,
        concurrency: cfg.DISCOVERY_CONCURRENCY,
        snmp: withSnmp,
        snmpConcurrency: cfg.DISCOVERY_SNMP_CONCURRENCY,
      });
      const created = await new DevicesService(app.db, app.ctx.events).upsertDiscovered(found, byUserId);
      // P3.4: the scan changed the device set the topology snapshot embeds —
      // drop the cached snapshot so the next GET re-syncs the new devices.
      app.ctx.cache.invalidate(CACHE_KEYS.topology);
      await app.db.execute(
        'UPDATE discovery_runs SET finished_at = ?, status = ?, found_count = ? WHERE id = ?',
        [nowIso(), 'completed', found.length, runId],
      );
      await app.ctx.events.emit({
        type: 'discovery.completed',
        severity: 'info',
        sourceType: 'discovery',
        sourceId: runId,
        message: `Сканирование сети завершено: найдено ${found.length} устройств, добавлено ${created}`,
        data: { subnets, found: found.length, created },
      });
    } catch (err) {
      const message = (err as Error).message;
      await app.db.execute(
        'UPDATE discovery_runs SET finished_at = ?, status = ?, error = ? WHERE id = ?',
        [nowIso(), 'failed', message, runId],
      );
      await app.ctx.events.emit({
        type: 'discovery.failed',
        severity: 'warning',
        sourceType: 'discovery',
        sourceId: runId,
        message: `Сканирование сети завершилось ошибкой: ${message}`,
      });
    }
  })();
  return runId;
}
