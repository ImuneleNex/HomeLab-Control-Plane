import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ManagedHostService } from './hosts.service.js';
import { MetricsService } from './metrics.service.js';
import { buildOverview } from './collector.js';
import { auditRequest, authUser } from '../../plugins/auth.js';
import { CACHE_KEYS, CACHE_TTL } from '../../cache/responseCache.js';

const hostSchema = z.object({
  name: z.string().min(1).max(128),
  address: z.string().min(1).max(255),
  hostType: z.enum(['agent', 'node_exporter']).default('agent'),
  agentUrl: z.string().url().max(255).optional().or(z.literal('')),
  scrapeIntervalMs: z.coerce.number().int().min(2000).max(3600000).optional(),
  enabled: z.boolean().optional(),
});

const updateHostSchema = hostSchema
  .partial()
  .extend({ rotateToken: z.boolean().optional() });

const idParam = z.object({ id: z.coerce.number().int() });

const rangeQuery = z.object({
  name: z.string().min(1).max(128),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});

export async function monitoringRoutes(app: FastifyInstance): Promise<void> {
  const hosts = new ManagedHostService(app.db, app.ctx.events);
  const metrics = new MetricsService(app.db);

  // P3.4: host CRUD and manual collect change the overview payload — drop the
  // cached snapshot right after the write commits, so the next GET rebuilds it.
  const invalidateOverview = () => app.ctx.cache.invalidate(CACHE_KEYS.monitoringOverview);

  // ---- Host management ----
  app.get('/api/monitoring/hosts', { preHandler: app.requirePerm('monitoring:read') }, async (request, reply) => {
    return reply.send({ hosts: await hosts.list() });
  });

  app.post('/api/monitoring/hosts', { preHandler: app.requirePerm('monitoring:manage') }, async (request, reply) => {
    const body = hostSchema.parse(request.body);
    const host = await hosts.create(body, authUser(request).id);
    invalidateOverview();
    await auditRequest(app, request, 'monitoring.host.create', 'managed_host', host.id, {
      name: host.name,
      hostType: host.hostType,
    });
    return reply.code(201).send({ host });
  });

  app.put('/api/monitoring/hosts/:id', { preHandler: app.requirePerm('monitoring:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const body = updateHostSchema.parse(request.body);
    const host = await hosts.update(params.id, body);
    if (!host) return reply.code(404).send({ error: 'host not found' });
    invalidateOverview();
    await auditRequest(app, request, 'monitoring.host.update', 'managed_host', host.id, body);
    return reply.send({ host });
  });

  app.delete('/api/monitoring/hosts/:id', { preHandler: app.requirePerm('monitoring:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const ok = await hosts.remove(params.id);
    if (!ok) return reply.code(404).send({ error: 'host not found' });
    invalidateOverview();
    await auditRequest(app, request, 'monitoring.host.delete', 'managed_host', params.id);
    return reply.send({ ok: true });
  });

  app.post('/api/monitoring/hosts/:id/rotate-token', { preHandler: app.requirePerm('monitoring:token:rotate') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const host = await hosts.update(params.id, { rotateToken: true });
    if (!host) return reply.code(404).send({ error: 'host not found' });
    invalidateOverview();
    // The raw token is returned exactly once (like at creation): the server
    // stores only the hash, so rotation is also the recovery path for a lost
    // token. Admin-only route — same trust level as host creation.
    await auditRequest(app, request, 'monitoring.host.rotate_token', 'managed_host', host.id);
    return reply.send({ ok: true, agentToken: host.agentToken, message: 'token rotated (agent must be reconfigured)' });
  });

  app.post('/api/monitoring/collect', { preHandler: app.requirePerm('monitoring:manage') }, async (request, reply) => {
    const count = await app.ctx.scheduler.collectOnce();
    // A manual collect refreshes the metrics the overview shows — drop the cache.
    invalidateOverview();
    await auditRequest(app, request, 'monitoring.collect', 'monitoring');
    return reply.send({ ok: true, scraped: count });
  });

  // ---- Metrics ----
  app.get('/api/monitoring/hosts/:id/metrics', { preHandler: app.requirePerm('monitoring:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const q = rangeQuery.parse(request.query);
    const host = await hosts.get(params.id);
    if (!host) return reply.code(404).send({ error: 'host not found' });
    const fromIso = q.from ?? new Date(Date.now() - 60 * 60_000).toISOString();
    const toIso = q.to ?? new Date().toISOString();
    const series = await metrics.range(params.id, q.name, fromIso, toIso, q.limit);
    return reply.send({
      host: { id: host.id, name: host.name },
      metric: q.name,
      from: fromIso,
      to: toIso,
      points: series.map((s) => ({ t: s.collectedAt, v: s.value, labels: s.labels })),
    });
  });

  app.get('/api/monitoring/hosts/:id/metrics/latest', { preHandler: app.requirePerm('monitoring:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const q = z.object({ names: z.string().max(1000).optional() }).parse(request.query);
    const names = q.names ? q.names.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const latest = await metrics.latest(params.id, names);
    return reply.send({
      metrics: latest.map((m) => ({
        name: m.name,
        value: m.value,
        unit: m.unit,
        labels: m.labels,
        collectedAt: m.collectedAt,
      })),
    });
  });

  app.get('/api/monitoring/hosts/:id/metrics/names', { preHandler: app.requirePerm('monitoring:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    return reply.send({ names: await metrics.metricNames(params.id) });
  });

  // ---- Overview (dashboard) ----
  async function computeOverview() {
    const all = await hosts.list();
    const byHost = await metrics.latestByHost();
    const overview = all.map((h) => {
      const latest = byHost.get(h.id) ?? new Map();
      const samples = [...latest.values()].map((m) => ({
        name: m.name,
        value: m.value,
        labels: m.labels,
      }));
      return {
        host: { id: h.id, name: h.name, hostType: h.hostType, status: h.lastError ? 'degraded' : h.lastOkAt ? 'ok' : 'unknown' },
        lastOkAt: h.lastOkAt,
        lastError: h.lastError,
        overview: buildOverview(samples),
        updatedAt: latest.size > 0 ? [...latest.values()].map((m) => m.collectedAt).reduce((a, b) => (a > b ? a : b)) : null,
      };
    });
    return { hosts: overview };
  }

  app.get('/api/monitoring/overview', { preHandler: app.requirePerm('monitoring:read') }, async (request, reply) => {
    // P3.4: cached — the TTL bounds staleness for metrics that arrive outside
    // the mutating routes (background scrapes, agent ingest).
    const cached = app.ctx.cache.get<Awaited<ReturnType<typeof computeOverview>>>(CACHE_KEYS.monitoringOverview);
    if (cached) return reply.send(cached);
    const payload = await computeOverview();
    app.ctx.cache.set(CACHE_KEYS.monitoringOverview, payload, CACHE_TTL.overviewMs);
    return reply.send(payload);
  });
}
