import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AlertsService } from './alerts.service.js';
import { validateCondition } from './alerts.conditions.js';
import { auditRequest } from '../../plugins/auth.js';
import { hasPermission } from '../../security/rbac.js';

const ruleSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(500).optional(),
  severity: z.enum(['info', 'warning', 'critical']).default('warning'),
  condition: z.record(z.string(), z.unknown()),
  enabled: z.boolean().optional(),
  cooldownSeconds: z.coerce.number().int().min(0).max(86400).optional(),
  throttleSeconds: z.coerce.number().int().min(0).max(3600).optional(),
});

const updateRuleSchema = ruleSchema.partial();

const channelSchema = z.object({
  name: z.string().min(1).max(128),
  type: z.enum(['telegram', 'webhook']),
  config: z.record(z.string(), z.unknown()),
  enabled: z.boolean().optional(),
});

const updateChannelSchema = channelSchema.partial();

const idParam = z.object({ id: z.coerce.number().int() });

const alertQuery = z.object({
  status: z.enum(['open', 'acknowledged', 'resolved']).optional(),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const SECRET_CONFIG_KEY = /(token|secret|key|password|passwd|auth|url)/i;

/** Redact secret-looking channel config values while keeping the object shape. */
function maskChannelConfig(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    out[key] = SECRET_CONFIG_KEY.test(key) ? '***' : value;
  }
  return out;
}

export async function alertRoutes(app: FastifyInstance): Promise<void> {
  const alerts = app.ctx.alerts;

  // ---- Rules ----
  app.get('/api/alerts/rules', { preHandler: app.requirePerm('alerts:read') }, async (request, reply) => {
    return reply.send({ rules: await alerts.listRules() });
  });

  app.post('/api/alerts/rules', { preHandler: app.requirePerm('alerts:manage') }, async (request, reply) => {
    const body = ruleSchema.parse(request.body);
    validateCondition(body.condition);
    const rule = await alerts.createRule(body);
    await auditRequest(app, request, 'alerts.rule.create', 'alert_rule', rule.id, { name: rule.name });
    return reply.code(201).send({ rule });
  });

  app.put('/api/alerts/rules/:id', { preHandler: app.requirePerm('alerts:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const body = updateRuleSchema.parse(request.body);
    if (body.condition) validateCondition(body.condition);
    const rule = await alerts.updateRule(params.id, body);
    if (!rule) return reply.code(404).send({ error: 'rule not found' });
    await auditRequest(app, request, 'alerts.rule.update', 'alert_rule', rule.id, body);
    return reply.send({ rule });
  });

  app.delete('/api/alerts/rules/:id', { preHandler: app.requirePerm('alerts:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const ok = await alerts.deleteRule(params.id);
    if (!ok) return reply.code(404).send({ error: 'rule not found' });
    await auditRequest(app, request, 'alerts.rule.delete', 'alert_rule', params.id);
    return reply.send({ ok: true });
  });

  // ---- Channels ----
  app.get('/api/alerts/channels', { preHandler: app.requirePerm('alerts:read') }, async (request, reply) => {
    const channels = await alerts.listChannels();
    // Secrets (botToken, webhook URL/token in query) must not reach read-only
    // roles. Only alerts:manage callers get the decrypted config; viewers get
    // a masked copy (shape preserved, values redacted).
    const canManage = hasPermission(request.user?.role, 'alerts:manage');
    return reply.send({
      channels: canManage
        ? channels
        : channels.map((c) => ({ ...c, config: maskChannelConfig(c.config) })),
    });
  });

  app.post('/api/alerts/channels', { preHandler: app.requirePerm('alerts:manage') }, async (request, reply) => {
    const body = channelSchema.parse(request.body);
    const channel = await alerts.createChannel(body);
    await auditRequest(app, request, 'alerts.channel.create', 'notification_channel', channel.id, {
      name: channel.name,
      type: channel.type,
    });
    return reply.code(201).send({ channel });
  });

  app.put('/api/alerts/channels/:id', { preHandler: app.requirePerm('alerts:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const body = updateChannelSchema.parse(request.body);
    const channel = await alerts.updateChannel(params.id, body);
    if (!channel) return reply.code(404).send({ error: 'channel not found' });
    await auditRequest(app, request, 'alerts.channel.update', 'notification_channel', channel.id);
    return reply.send({ channel });
  });

  app.delete('/api/alerts/channels/:id', { preHandler: app.requirePerm('alerts:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const ok = await alerts.deleteChannel(params.id);
    if (!ok) return reply.code(404).send({ error: 'channel not found' });
    await auditRequest(app, request, 'alerts.channel.delete', 'notification_channel', params.id);
    return reply.send({ ok: true });
  });

  app.post('/api/alerts/channels/:id/test', { preHandler: app.requirePerm('alerts:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const result = await alerts.testChannel(params.id);
    await auditRequest(app, request, 'alerts.channel.test', 'notification_channel', params.id);
    return reply.send(result);
  });

  // ---- Alerts ----
  app.get('/api/alerts', { preHandler: app.requirePerm('alerts:read') }, async (request, reply) => {
    const q = alertQuery.parse(request.query);
    return reply.send({ alerts: await alerts.listAlerts(q) });
  });

  // ---- Notification delivery log (P2.19) ----
  app.get('/api/alerts/notifications', { preHandler: app.requirePerm('alerts:read') }, async (request, reply) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(50),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .parse(request.query);
    return reply.send({ notifications: await alerts.listNotifications(q.limit, q.offset) });
  });

  app.get('/api/alerts/:id', { preHandler: app.requirePerm('alerts:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const alert = await alerts.getAlert(params.id);
    if (!alert) return reply.code(404).send({ error: 'alert not found' });
    return reply.send({ alert });
  });

  app.patch('/api/alerts/:id/acknowledge', { preHandler: app.requirePerm('alerts:ack') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const alert = await alerts.acknowledgeAlert(params.id, request.user?.id);
    if (!alert) return reply.code(404).send({ error: 'alert not found' });
    await auditRequest(app, request, 'alerts.acknowledge', 'alert', alert.id);
    return reply.send({ alert });
  });

  app.patch('/api/alerts/:id/resolve', { preHandler: app.requirePerm('alerts:ack') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const alert = await alerts.resolveAlert(params.id);
    if (!alert) return reply.code(404).send({ error: 'alert not found' });
    await auditRequest(app, request, 'alerts.resolve', 'alert', alert.id);
    return reply.send({ alert });
  });
}
