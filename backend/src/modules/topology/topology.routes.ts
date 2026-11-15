import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TopologyService } from './topology.service.js';
import { auditRequest } from '../../plugins/auth.js';

const nodeSchema = z.object({
  deviceId: z.coerce.number().int().nullable().optional(),
  label: z.string().min(1).max(128),
  nodeType: z.string().max(32).optional(),
  x: z.coerce.number().min(-10000).max(10000).optional(),
  y: z.coerce.number().min(-10000).max(10000).optional(),
  color: z.string().max(16).optional(),
});

const updateNodeSchema = z.object({
  label: z.string().min(1).max(128).optional(),
  x: z.coerce.number().min(-10000).max(10000).optional(),
  y: z.coerce.number().min(-10000).max(10000).optional(),
  color: z.string().max(16).optional(),
});

const edgeSchema = z.object({
  sourceNodeId: z.coerce.number().int(),
  targetNodeId: z.coerce.number().int(),
  label: z.string().max(64).optional(),
});

const layoutSchema = z.object({
  positions: z.array(z.object({ id: z.coerce.number().int(), x: z.coerce.number(), y: z.coerce.number() })).max(500),
});

export async function topologyRoutes(app: FastifyInstance): Promise<void> {
  const topology = new TopologyService(app.db);

  app.get('/api/topology', { preHandler: app.requirePerm('topology:read') }, async (request, reply) => {
    await topology.syncFromDevices();
    return reply.send(await topology.getSnapshot());
  });

  app.post('/api/topology/nodes', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = nodeSchema.parse(request.body);
    const node = await topology.createNode(body);
    await auditRequest(app, request, 'topology.node.create', 'topology', node.id);
    return reply.code(201).send({ node });
  });

  app.put('/api/topology/nodes/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const body = updateNodeSchema.parse(request.body);
    const node = await topology.updateNode(params.id, body);
    if (!node) return reply.code(404).send({ error: 'node not found' });
    await auditRequest(app, request, 'topology.node.update', 'topology', node.id, body);
    return reply.send({ node });
  });

  app.delete('/api/topology/nodes/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    await topology.deleteNode(params.id);
    await auditRequest(app, request, 'topology.node.delete', 'topology', params.id);
    return reply.send({ ok: true });
  });

  app.post('/api/topology/edges', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = edgeSchema.parse(request.body);
    if (body.sourceNodeId === body.targetNodeId) {
      return reply.code(400).send({ error: 'cannot connect a node to itself' });
    }
    const edge = await topology.createEdge(body);
    await auditRequest(app, request, 'topology.edge.create', 'topology', edge.id);
    return reply.code(201).send({ edge });
  });

  app.delete('/api/topology/edges/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const ok = await topology.deleteEdge(params.id);
    if (!ok) return reply.code(404).send({ error: 'edge not found' });
    await auditRequest(app, request, 'topology.edge.delete', 'topology', params.id);
    return reply.send({ ok: true });
  });

  app.put('/api/topology/layout', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = layoutSchema.parse(request.body);
    await topology.saveLayout(body.positions);
    await auditRequest(app, request, 'topology.layout.save', 'topology');
    return reply.send({ ok: true, saved: body.positions.length });
  });
}
