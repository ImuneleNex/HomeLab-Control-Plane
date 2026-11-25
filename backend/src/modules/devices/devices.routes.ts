import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DevicesService } from './devices.service.js';
import { auditRequest, authUser } from '../../plugins/auth.js';
import { DEVICE_TYPES } from '../../discovery/classify.js';
import type { DeviceType } from '../../discovery/types.js';
import { CACHE_KEYS } from '../../cache/responseCache.js';

const deviceTypes: DeviceType[] = DEVICE_TYPES;

const createSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  ip: z.ipv4(),
  mac: z.string().regex(/^[0-9a-fA-F:.-]{11,17}$/).optional(),
  hostname: z.string().max(255).optional(),
  deviceType: z.enum(deviceTypes as [DeviceType, ...DeviceType[]]).optional(),
  os: z.string().max(64).optional(),
  model: z.string().max(128).optional(),
  notes: z.string().max(1000).optional(),
  isManaged: z.boolean().optional(),
  isMonitored: z.boolean().optional(),
});

const updateSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  ip: z.ipv4().optional(),
  mac: z.string().regex(/^[0-9a-fA-F:.-]{11,17}$/).optional(),
  hostname: z.string().max(255).optional(),
  deviceType: z.enum(deviceTypes as [DeviceType, ...DeviceType[]]).optional(),
  os: z.string().max(64).optional(),
  vendor: z.string().max(128).optional(),
  model: z.string().max(128).optional(),
  subnet: z.string().max(64).optional(),
  notes: z.string().max(1000).optional(),
  isManaged: z.boolean().optional(),
  isMonitored: z.boolean().optional(),
});

const listQuery = z.object({
  status: z.enum(['online', 'offline', 'unknown']).optional(),
  deviceType: z.enum(deviceTypes as [DeviceType, ...DeviceType[]]).optional(),
  source: z.enum(['discovered', 'manual']).optional(),
  search: z.string().max(128).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

/** P2.18: UNIQUE(devices.ip) turns a duplicate create into a DB error — map
 * it to a clean 409 instead of leaking a 500. */
function isUniqueIpViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  const msg = e.message ?? '';
  return (
    e.code === '23505' ||
    e.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    /UNIQUE constraint failed: devices\.ip/i.test(msg) ||
    /duplicate key value violates unique constraint "uq_devices_ip"/i.test(msg)
  );
}

export async function deviceRoutes(app: FastifyInstance): Promise<void> {
  const devices = new DevicesService(app.db, app.ctx.events);

  // P3.4: every device mutation changes what /api/topology shows (the snapshot
  // embeds device info and the next GET re-runs syncFromDevices), so each
  // mutating handler drops the cached topology snapshot after the write.
  const invalidateTopology = () => app.ctx.cache.invalidate(CACHE_KEYS.topology);

  app.get('/api/devices', { preHandler: app.requirePerm('devices:read') }, async (request, reply) => {
    const q = listQuery.parse(request.query);
    const list = await devices.list(q);
    // P2.1: total is the real match count for the filters (ignores pagination),
    // not the size of the current page.
    const total = await devices.count(q);
    return reply.send({ devices: list, total });
  });

  app.get('/api/devices/:id', { preHandler: app.requirePerm('devices:read') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const device = await devices.get(params.id);
    if (!device) return reply.code(404).send({ error: 'device not found' });
    return reply.send({ device });
  });

  app.post('/api/devices', { preHandler: app.requirePerm('devices:write') }, async (request, reply) => {
    const body = createSchema.parse(request.body);
    let device: Awaited<ReturnType<typeof devices.create>>;
    try {
      device = await devices.create(body, authUser(request).id);
    } catch (err) {
      if (isUniqueIpViolation(err)) {
        return reply.code(409).send({ error: 'conflict', message: 'устройство с таким IP уже существует' });
      }
      throw err;
    }
    invalidateTopology();
    await auditRequest(app, request, 'devices.create', 'device', device.id, { ip: device.ip });
    return reply.code(201).send({ device });
  });

  app.put('/api/devices/:id', { preHandler: app.requirePerm('devices:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const body = updateSchema.parse(request.body);
    let device: Awaited<ReturnType<typeof devices.update>>;
    try {
      device = await devices.update(params.id, body, authUser(request).id);
    } catch (err) {
      if (isUniqueIpViolation(err)) {
        return reply.code(409).send({ error: 'conflict', message: 'устройство с таким IP уже существует' });
      }
      throw err;
    }
    if (!device) return reply.code(404).send({ error: 'device not found' });
    invalidateTopology();
    await auditRequest(app, request, 'devices.update', 'device', device.id, body);
    return reply.send({ device });
  });

  app.delete('/api/devices/:id', { preHandler: app.requirePerm('devices:delete') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const ok = await devices.remove(params.id);
    if (!ok) return reply.code(404).send({ error: 'device not found' });
    invalidateTopology();
    await auditRequest(app, request, 'devices.delete', 'device', params.id);
    return reply.send({ ok: true });
  });

  app.post('/api/devices/:id/refresh', { preHandler: app.requirePerm('devices:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const device = await devices.refreshDevice(params.id);
    if (!device) return reply.code(404).send({ error: 'device not found' });
    invalidateTopology();
    return reply.send({ device });
  });

  app.get('/api/devices/:id/history', { preHandler: app.requirePerm('devices:read') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const q = z.object({ limit: z.coerce.number().int().min(1).max(2000).default(500) }).parse(request.query);
    const rows = await app.db.query<{ status: string; latency_ms: number | null; collected_at: string }>(
      'SELECT status, latency_ms, collected_at FROM device_history WHERE device_id = ? ORDER BY collected_at DESC LIMIT ?',
      [params.id, q.limit],
    );
    return reply.send({
      history: rows
        .reverse()
        .map((r) => ({ status: r.status, latencyMs: r.latency_ms, collectedAt: r.collected_at })),
    });
  });

  app.get('/api/devices/stats', { preHandler: app.requirePerm('devices:read') }, async (request, reply) => {
    const rows = await app.db.query<{ status: string; count: number }>(
      'SELECT status, COUNT(*) AS count FROM devices GROUP BY status',
    );
    const stats = { online: 0, offline: 0, unknown: 0, total: 0 };
    for (const r of rows) {
      const key = r.status as keyof typeof stats;
      if (key in stats) stats[key] = Number(r.count);
    }
    stats.total = stats.online + stats.offline + stats.unknown;
    return reply.send(stats);
  });
}
