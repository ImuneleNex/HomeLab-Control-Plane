import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AuditService } from './audit.service.js';

export async function auditRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/audit', { preHandler: app.requirePerm('audit:read') }, async (request, reply) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        userId: z.coerce.number().int().optional(),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .parse(request.query);
    const audit = new AuditService(app.db);
    return reply.send({ entries: await audit.list(q.limit, q.userId, q.offset) });
  });
}
