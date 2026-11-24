import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ManagedHostService } from '../monitoring/hosts.service.js';
import { MetricsService } from '../monitoring/metrics.service.js';
import { StorageService } from '../storage/storage.service.js';
import { EventsService } from '../events/events.service.js';
import { hashToken } from '../../security/password.js';
import { logger } from '../../logger.js';

/**
 * Agent-facing endpoints. Authenticated by the per-host agent token
 * (sha256 stored server-side); agents never touch the user API.
 */

const metricSchema = z.object({
  name: z.string().min(1).max(128),
  value: z.number(),
  unit: z.string().max(32).optional(),
  labels: z.record(z.string().max(128), z.string().max(256)).optional(),
});

const diskSchema = z.object({
  device: z.string().max(128),
  model: z.string().max(255).optional(),
  serial: z.string().max(255).optional(),
  sizeBytes: z.number().optional(),
  kind: z.string().max(32).optional(),
  status: z.string().max(32).optional(),
  smartOk: z.boolean().nullable().optional(),
  smart: z.record(z.string(), z.unknown()).optional(),
});

const fsSchema = z.object({
  mountPoint: z.string().max(255),
  device: z.string().max(128),
  fsType: z.string().max(32).optional(),
  totalBytes: z.number().optional(),
  usedBytes: z.number().optional(),
  freeBytes: z.number().optional(),
});

const metricsPayloadSchema = z.object({
  hostname: z.string().max(255).optional(),
  platform: z.string().max(64).optional(),
  arch: z.string().max(64).optional(),
  agentVersion: z.string().max(32).optional(),
  metrics: z.array(metricSchema).max(500),
  storage: z
    .object({
      disks: z.array(diskSchema).max(64).optional(),
      filesystems: z.array(fsSchema).max(64).optional(),
    })
    .optional(),
});

const eventSchema = z.object({
  type: z.string().min(1).max(64),
  severity: z.enum(['info', 'warning', 'critical']).default('info'),
  message: z.string().min(1).max(2000),
  data: z.record(z.string(), z.unknown()).optional(),
});

export async function agentRoutes(app: FastifyInstance): Promise<void> {
  const hosts = new ManagedHostService(app.db, app.ctx.events);
  const metrics = new MetricsService(app.db);
  const storage = new StorageService(app.db);
  const events = new EventsService(app.db, app.bus);

  async function authAgent(request: { headers: Record<string, string | string[] | undefined> }) {
    const header = request.headers.authorization ?? request.headers['x-agent-token'];
    const raw = Array.isArray(header) ? header[0] : header;
    if (!raw || !raw.startsWith('Bearer ')) {
      throw Object.assign(new Error('missing agent token'), { statusCode: 401 });
    }
    const token = raw.slice(7);
    const host = await hosts.findByToken(token);
    if (!host || !host.enabled) {
      throw Object.assign(new Error('invalid agent token'), { statusCode: 401 });
    }
    return host;
  }

  // Agent ingest endpoints are throttled per token (P1.2), not per IP: a
  // leaked token must not be able to flood the DB from any network.
  const tokenKey = (request: FastifyRequest) => {
    const header = request.headers.authorization ?? request.headers['x-agent-token'];
    const raw = Array.isArray(header) ? header[0] : header;
    const token = raw && raw.startsWith('Bearer ') ? raw.slice(7) : (raw ?? '');
    return `agent:${hashToken(token)}`;
  };
  const metricsLimited = { config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: tokenKey } } };
  const eventsLimited = { config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: tokenKey } } };

  app.post('/api/agent/metrics', metricsLimited, async (request, reply) => {
    const host = await authAgent(request);
    const body = metricsPayloadSchema.parse(request.body);
    await metrics.ingest(host.id, body.metrics);
    if (body.storage) {
      await storage.replace(host.id, {
        disks: body.storage.disks ?? [],
        filesystems: body.storage.filesystems ?? [],
      });
    }
    await hosts.markOk(host.id);
    logger.debug({ host: host.name, count: body.metrics.length }, 'agent metrics ingested');
    return reply.send({
      ok: true,
      intervalMs: host.scrapeIntervalMs,
      serverTime: new Date().toISOString(),
    });
  });

  app.post('/api/agent/events', eventsLimited, async (request, reply) => {
    const host = await authAgent(request);
    const body = eventSchema.parse(request.body);
    await events.emit({
      type: body.type,
      severity: body.severity,
      sourceType: 'managed_host',
      sourceId: host.id,
      message: `${host.name}: ${body.message}`,
      data: body.data,
    });
    return reply.send({ ok: true });
  });

  app.get('/api/agent/config', async (request, reply) => {
    const host = await authAgent(request);
    return reply.send({
      hostId: host.id,
      hostname: host.name,
      intervalMs: host.scrapeIntervalMs,
      serverTime: new Date().toISOString(),
    });
  });

  app.get('/api/healthz', async () => ({ ok: true, service: 'homelab-backend', time: new Date().toISOString() }));
}
