import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { StorageService } from './storage.service.js';
import { ManagedHostService } from '../monitoring/hosts.service.js';

const idParam = z.object({ id: z.coerce.number().int() });

export async function storageRoutes(app: FastifyInstance): Promise<void> {
  const storage = new StorageService(app.db);
  const hosts = new ManagedHostService(app.db, app.ctx.events);

  app.get('/api/storage/hosts/:id/disks', { preHandler: app.requirePerm('storage:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const host = await hosts.get(params.id);
    if (!host) return reply.code(404).send({ error: 'host not found' });
    return reply.send({ host: { id: host.id, name: host.name }, disks: await storage.disks(host.id) });
  });

  app.get('/api/storage/hosts/:id/filesystems', { preHandler: app.requirePerm('storage:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const host = await hosts.get(params.id);
    if (!host) return reply.code(404).send({ error: 'host not found' });
    return reply.send({
      host: { id: host.id, name: host.name },
      filesystems: await storage.filesystems(host.id),
    });
  });

  app.get('/api/storage/summary', { preHandler: app.requirePerm('storage:read') }, async (request, reply) => {
    const all = await hosts.list();
    const summary = await storage.summary();
    const byHost = new Map(summary.map((s) => [s.hostId, s]));
    const result = all.map((h) => {
      const s = byHost.get(h.id);
      return {
        host: { id: h.id, name: h.name },
        totalBytes: s?.totalBytes ?? 0,
        usedBytes: s?.usedBytes ?? 0,
        disks: s?.disks ?? 0,
        smartFailures: s?.smartFailures ?? 0,
      };
    });
    const totals = summary.reduce(
      (acc, s) => ({
        totalBytes: acc.totalBytes + s.totalBytes,
        usedBytes: acc.usedBytes + s.usedBytes,
        smartFailures: acc.smartFailures + s.smartFailures,
      }),
      { totalBytes: 0, usedBytes: 0, smartFailures: 0 },
    );
    return reply.send({ hosts: result, totals });
  });
}
