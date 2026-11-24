import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

export async function eventsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/events', { preHandler: app.requirePerm('events:read') }, async (request, reply) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        sinceId: z.coerce.number().int().optional(),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .parse(request.query);
    const events = await app.ctx.events.list(q.limit, q.sinceId ? String(q.sinceId) : undefined, q.offset);
    return reply.send({ events });
  });

  app.get('/api/events/latest-id', { preHandler: app.requirePerm('events:read') }, async (request, reply) => {
    return reply.send({ latestId: await app.ctx.events.latest() });
  });
}
