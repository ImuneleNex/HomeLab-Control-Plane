import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AutomationService } from './automation.service.js';
import { auditRequest, authUser } from '../../plugins/auth.js';

const actionSchema = z.object({
  type: z.enum(['notify', 'create_alert', 'docker_restart', 'docker_start', 'docker_stop', 'webhook']),
  // loose payload fields
  channelId: z.coerce.number().int().optional(),
  message: z.string().max(2000).optional(),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  hostId: z.coerce.number().int().optional(),
  containerName: z.string().max(128).optional(),
  url: z.string().url().max(512).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

const automationSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(500).optional(),
  trigger: z.record(z.string(), z.unknown()),
  condition: z.record(z.string(), z.unknown()).optional(),
  actions: z.array(actionSchema).min(1).max(10),
  enabled: z.boolean().optional(),
  maxExecutionsPerHour: z.coerce.number().int().min(1).max(120).optional(),
  cooldownSeconds: z.coerce.number().int().min(0).max(86400).optional(),
});

const updateSchema = automationSchema.partial();

const idParam = z.object({ id: z.coerce.number().int() });

export async function automationRoutes(app: FastifyInstance): Promise<void> {
  const automation = app.ctx.automation;

  app.get('/api/automations', { preHandler: app.requirePerm('automation:read') }, async (request, reply) => {
    return reply.send({ automations: await automation.list() });
  });

  app.post('/api/automations', { preHandler: app.requirePerm('automation:manage') }, async (request, reply) => {
    const body = automationSchema.parse(request.body);
    const record = await automation.create(body, authUser(request).id);
    await auditRequest(app, request, 'automation.create', 'automation', record.id, { name: record.name });
    return reply.code(201).send({ automation: record });
  });

  app.put('/api/automations/:id', { preHandler: app.requirePerm('automation:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const body = updateSchema.parse(request.body);
    const record = await automation.update(params.id, body);
    if (!record) return reply.code(404).send({ error: 'automation not found' });
    await auditRequest(app, request, 'automation.update', 'automation', record.id, body);
    return reply.send({ automation: record });
  });

  app.delete('/api/automations/:id', { preHandler: app.requirePerm('automation:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const ok = await automation.delete(params.id);
    if (!ok) return reply.code(404).send({ error: 'automation not found' });
    await auditRequest(app, request, 'automation.delete', 'automation', params.id);
    return reply.send({ ok: true });
  });

  app.get('/api/automations/runs', { preHandler: app.requirePerm('automation:read') }, async (request, reply) => {
    const q = z.object({ automationId: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).parse(request.query);
    return reply.send({ runs: await automation.runs(q.automationId, q.limit ?? 50) });
  });

  app.post('/api/automations/:id/test', { preHandler: app.requirePerm('automation:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const record = await automation.get(params.id);
    if (!record) return reply.code(404).send({ error: 'automation not found' });
    // P2.7: real dry-run — evaluates the trigger/condition against live data
    // without executing actions or persisting a run.
    const result = await automation.dryRun(params.id);
    if (!result.ok) return reply.code(400).send({ error: result.message });
    await auditRequest(app, request, 'automation.test', 'automation', params.id, {
      conditionMet: result.conditionMet,
    });
    return reply.send({ ok: true, conditionMet: result.conditionMet, message: result.message });
  });
}
