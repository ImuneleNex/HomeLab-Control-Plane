import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { EdgeConflictError, type TopologySnapshot } from './topology.service.js';
import { auditRequest } from '../../plugins/auth.js';
import { getConfig } from '../../config.js';
import { logger } from '../../logger.js';
import { nowIso } from '../../db/index.js';
import { CACHE_KEYS, CACHE_TTL } from '../../cache/responseCache.js';

interface DiscoverJob {
  id: string;
  status: 'running' | 'done' | 'error';
  startedAt: string;
  finishedAt: string | null;
  /** Running jobs update this while the discovery is still active (P2.9). */
  lastHeartbeatAt: string;
  lldp: number;
  mac: number;
  created: number;
  error: string | null;
}

/** In-memory discovery job registry (P2-3). Jobs expire after 10 minutes. */
const JOBS = new Map<string, DiscoverJob>();
const JOB_TTL_MS = 10 * 60 * 1000;
/** Heartbeat cadence for running jobs — far below the TTL. */
const JOB_HEARTBEAT_MS = 30 * 1000;

/**
 * P2.9: a job is expired when it finished longer ago than the TTL, or when a
 * RUNNING job has not sent a heartbeat for the TTL — a crashed discovery must
 * never block future ones forever.
 */
export function isDiscoveryJobExpired(job: DiscoverJob, cutoff: number): boolean {
  const finished = job.finishedAt ? new Date(job.finishedAt).getTime() : 0;
  if (finished > 0) return finished < cutoff;
  const last = Date.parse(job.lastHeartbeatAt ?? job.startedAt) || 0;
  return last > 0 && last < cutoff;
}

function pruneJobs(): void {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of JOBS) {
    if (isDiscoveryJobExpired(job, cutoff)) JOBS.delete(id);
  }
}

/**
 * P2.31: node types are an enum, not an arbitrary string. The 16 device
 * categories match `frontend/src/topology/constants.ts`; `'device'` is the
 * backend's default for manual nodes (topology.service.ts), so it must stay
 * accepted or export→import round-trips of manual nodes would break.
 */
const NODE_TYPES = [
  'router', 'switch', 'firewall', 'server', 'nas', 'workstation', 'laptop',
  'smartphone', 'printer', 'ap', 'iot', 'camera', 'tv', 'speaker', 'vm', 'unknown',
  'device',
] as const;

const nodeTypeEnum = z.enum(NODE_TYPES);

const importSchema = z.object({
  nodes: z
    .array(
      z.object({
        id: z.coerce.number().int(),
        label: z.string().min(1).max(128),
        nodeType: nodeTypeEnum.optional(),
        x: z.coerce.number().min(-10000).max(10000).optional(),
        y: z.coerce.number().min(-10000).max(10000).optional(),
        color: z.string().max(16).optional(),
      }),
    )
    .min(1)
    .max(5000),
  edges: z
    .array(
      z.object({
        sourceNodeId: z.coerce.number().int(),
        targetNodeId: z.coerce.number().int(),
        label: z.string().max(64).optional(),
        linkType: z.enum(['physical', 'logical']).optional(),
        speedMbps: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
        confidence: z.coerce.number().min(0).max(1).optional(),
      }),
    )
    .max(5000)
    .optional()
    .default([]),
  groups: z
    .array(
      z.object({
        name: z.string().min(1).max(64),
        description: z.string().max(255).optional(),
        color: z.string().max(16).optional(),
        nodeIds: z.array(z.coerce.number().int()).max(5000).optional(),
      }),
    )
    .max(500)
    .optional()
    .default([]),
});

const nodeSchema = z.object({
  deviceId: z.coerce.number().int().nullable().optional(),
  label: z.string().min(1).max(128),
  nodeType: nodeTypeEnum.optional(),
  x: z.coerce.number().min(-10000).max(10000).optional(),
  y: z.coerce.number().min(-10000).max(10000).optional(),
  color: z.string().max(16).optional(),
});

const updateNodeSchema = z.object({
  label: z.string().min(1).max(128).optional(),
  nodeType: nodeTypeEnum.optional(),
  x: z.coerce.number().min(-10000).max(10000).optional(),
  y: z.coerce.number().min(-10000).max(10000).optional(),
  color: z.string().max(16).optional(),
});

const edgeSchema = z.object({
  sourceNodeId: z.coerce.number().int(),
  targetNodeId: z.coerce.number().int(),
  label: z.string().max(64).optional(),
  sourceInterface: z.string().max(128).optional(),
  targetInterface: z.string().max(128).optional(),
  speedMbps: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
  linkType: z.enum(['physical', 'logical']).optional(),
  confidence: z.coerce.number().min(0).max(1).optional(),
});

const updateEdgeSchema = z.object({
  label: z.string().max(64).optional(),
  sourceInterface: z.string().max(128).optional(),
  targetInterface: z.string().max(128).optional(),
  speedMbps: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
  linkType: z.enum(['physical', 'logical']).optional(),
  confidence: z.coerce.number().min(0).max(1).optional(),
});

const layoutSchema = z.object({
  positions: z.array(z.object({ id: z.coerce.number().int(), x: z.coerce.number(), y: z.coerce.number() })).max(500),
});

const interfaceSchema = z.object({
  nodeId: z.coerce.number().int(),
  name: z.string().min(1).max(128),
  mac: z.string().max(32).optional(),
  ip: z.string().max(64).optional(),
  speedMbps: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
  status: z.enum(['up', 'down', 'unknown']).optional(),
  vlanId: z.coerce.number().int().min(1).max(4095).nullable().optional(),
  ifType: z.string().max(32).optional(),
});

const updateInterfaceSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  mac: z.string().max(32).optional(),
  ip: z.string().max(64).optional(),
  speedMbps: z.coerce.number().int().min(0).max(1_000_000).nullable().optional(),
  status: z.enum(['up', 'down', 'unknown']).optional(),
  vlanId: z.coerce.number().int().min(1).max(4095).nullable().optional(),
  ifType: z.string().max(32).optional(),
});

const groupSchema = z.object({
  name: z.string().min(1).max(64),
  description: z.string().max(255).optional(),
  color: z.string().max(16).optional(),
});

const updateGroupSchema = z.object({
  name: z.string().min(1).max(64).optional(),
  description: z.string().max(255).optional(),
  color: z.string().max(16).optional(),
});

export async function topologyRoutes(app: FastifyInstance): Promise<void> {
  const topology = app.ctx.topology;
  // P2.14: SNMP settings come from the validated config, never process.env.
  const snmpOptions = () => {
    const community = getConfig().SNMP_COMMUNITY;
    return {
      enabled: Boolean(community),
      community: community || 'public',
    };
  };

  // P3.4: every handler below that changes the snapshot invalidates the cache
  // AFTER the DB write has committed, so the next GET rebuilds from fresh data.
  const invalidateTopology = () => app.ctx.cache.invalidate(CACHE_KEYS.topology);

  app.get('/api/topology', { preHandler: app.requirePerm('topology:read') }, async (request, reply) => {
    const cached = app.ctx.cache.get<TopologySnapshot>(CACHE_KEYS.topology);
    if (cached) return reply.send(cached);
    // P3.2: reads are read-only — no syncFromDevices() writes here. Fresh
    // devices show up via the background sync loop and the explicit
    // POST /api/topology/sync below; the short TTL bounds staleness in between.
    const snapshot = await topology.getSnapshot();
    app.ctx.cache.set(CACHE_KEYS.topology, snapshot, CACHE_TTL.topologyMs);
    return reply.send(snapshot);
  });

  // P3.2: explicit, on-demand device→node reconciliation (e.g. right after a
  // discovery scan). Returns the number of topology nodes created.
  app.post('/api/topology/sync', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const created = await topology.syncFromDevices();
    invalidateTopology();
    await auditRequest(app, request, 'topology.sync', 'topology');
    return reply.send({ synced: true, created: created.length });
  });

  // ---------- nodes ----------

  app.post('/api/topology/nodes', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = nodeSchema.parse(request.body);
    // P2.8: a node referencing a device that does not exist would otherwise be
    // silently dropped by the next syncFromDevices — refuse it up front.
    if (body.deviceId != null) {
      const device = await app.db.queryOne<{ id: number }>('SELECT id FROM devices WHERE id = ?', [body.deviceId]);
      if (!device) return reply.code(404).send({ error: 'device not found' });
    }
    const node = await topology.createNode(body);
    invalidateTopology();
    await auditRequest(app, request, 'topology.node.create', 'topology', node.id);
    return reply.code(201).send({ node });
  });

  app.get('/api/topology/nodes/:id', { preHandler: app.requirePerm('topology:read') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const detail = await topology.getNodeDetail(params.id);
    if (!detail) return reply.code(404).send({ error: 'node not found' });
    return reply.send(detail);
  });

  app.put('/api/topology/nodes/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const body = updateNodeSchema.parse(request.body);
    const node = await topology.updateNode(params.id, body);
    if (!node) return reply.code(404).send({ error: 'node not found' });
    invalidateTopology();
    await auditRequest(app, request, 'topology.node.update', 'topology', node.id, body);
    return reply.send({ node });
  });

  app.delete('/api/topology/nodes/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const result = await topology.deleteNode(params.id);
    invalidateTopology();
    await auditRequest(app, request, 'topology.node.delete', 'topology', params.id);
    return reply.send({ ok: true, deleted: result.deleted, hidden: result.hidden });
  });

  // Hidden (device-backed) nodes — unhide + list (P2-2).
  app.get('/api/topology/nodes/hidden', { preHandler: app.requirePerm('topology:read') }, async (request, reply) => {
    return reply.send({ nodes: await topology.listHiddenNodes() });
  });

  app.post('/api/topology/nodes/:id/unhide', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const ok = await topology.unhideNode(params.id);
    if (!ok) return reply.code(404).send({ error: 'node not found' });
    invalidateTopology();
    await auditRequest(app, request, 'topology.node.unhide', 'topology', params.id);
    return reply.send({ ok: true });
  });

  // ---------- edges ----------

  app.post('/api/topology/edges', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = edgeSchema.parse(request.body);
    if (body.sourceNodeId === body.targetNodeId) {
      return reply.code(400).send({ error: 'cannot connect a node to itself' });
    }
    try {
      const edge = await topology.createEdge(body);
      invalidateTopology();
      await auditRequest(app, request, 'topology.edge.create', 'topology', edge.id);
      return reply.code(201).send({ edge });
    } catch (err) {
      if (err instanceof EdgeConflictError) {
        return reply.code(409).send({
          error: err.code,
          message: err.message,
          edge: err.existing,
        });
      }
      throw err;
    }
  });

  app.put('/api/topology/edges/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const body = updateEdgeSchema.parse(request.body);
    const edge = await topology.updateEdge(params.id, body);
    if (!edge) return reply.code(404).send({ error: 'edge not found' });
    invalidateTopology();
    await auditRequest(app, request, 'topology.edge.update', 'topology', edge.id, body);
    return reply.send({ edge });
  });

  app.delete('/api/topology/edges/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const ok = await topology.deleteEdge(params.id);
    if (!ok) return reply.code(404).send({ error: 'edge not found' });
    invalidateTopology();
    await auditRequest(app, request, 'topology.edge.delete', 'topology', params.id);
    return reply.send({ ok: true });
  });

  app.put('/api/topology/layout', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = layoutSchema.parse(request.body);
    await topology.saveLayout(body.positions);
    invalidateTopology();
    await auditRequest(app, request, 'topology.layout.save', 'topology');
    return reply.send({ ok: true, saved: body.positions.length });
  });

  // ---------- interfaces ----------
  // Interfaces are NOT part of /api/topology (they live on the node detail
  // endpoint), so interface CRUD intentionally does not invalidate the cache.

  app.get('/api/topology/interfaces', { preHandler: app.requirePerm('topology:read') }, async (request, reply) => {
    const q = z.object({ nodeId: z.coerce.number().int().optional() }).parse(request.query);
    return reply.send({ interfaces: await topology.listInterfaces(q.nodeId) });
  });

  app.post('/api/topology/interfaces', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = interfaceSchema.parse(request.body);
    const iface = await topology.createInterface(body);
    await auditRequest(app, request, 'topology.interface.create', 'topology', iface.id);
    return reply.code(201).send({ interface: iface });
  });

  app.put('/api/topology/interfaces/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const body = updateInterfaceSchema.parse(request.body);
    const iface = await topology.updateInterface(params.id, body);
    if (!iface) return reply.code(404).send({ error: 'interface not found' });
    await auditRequest(app, request, 'topology.interface.update', 'topology', iface.id, body);
    return reply.send({ interface: iface });
  });

  app.delete('/api/topology/interfaces/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const ok = await topology.deleteInterface(params.id);
    if (!ok) return reply.code(404).send({ error: 'interface not found' });
    await auditRequest(app, request, 'topology.interface.delete', 'topology', params.id);
    return reply.send({ ok: true });
  });

  // ---------- groups ----------

  app.get('/api/topology/groups', { preHandler: app.requirePerm('topology:read') }, async (request, reply) => {
    return reply.send({ groups: await topology.listGroups() });
  });

  app.post('/api/topology/groups', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = groupSchema.parse(request.body);
    const group = await topology.createGroup(body);
    invalidateTopology();
    await auditRequest(app, request, 'topology.group.create', 'topology', group.id);
    return reply.code(201).send({ group });
  });

  app.put('/api/topology/groups/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const body = updateGroupSchema.parse(request.body);
    const group = await topology.updateGroup(params.id, body);
    if (!group) return reply.code(404).send({ error: 'group not found' });
    invalidateTopology();
    await auditRequest(app, request, 'topology.group.update', 'topology', group.id, body);
    return reply.send({ group });
  });

  app.delete('/api/topology/groups/:id', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const ok = await topology.deleteGroup(params.id);
    if (!ok) return reply.code(404).send({ error: 'group not found' });
    invalidateTopology();
    await auditRequest(app, request, 'topology.group.delete', 'topology', params.id);
    return reply.send({ ok: true });
  });

  app.post(
    '/api/topology/nodes/:nodeId/groups/:groupId',
    { preHandler: app.requirePerm('topology:write') },
    async (request, reply) => {
      const params = z
        .object({ nodeId: z.coerce.number().int(), groupId: z.coerce.number().int() })
        .parse(request.params);
      await topology.assignNodeToGroup(params.nodeId, params.groupId);
      invalidateTopology();
      await auditRequest(app, request, 'topology.group.assign', 'topology', params.groupId, {
        nodeId: params.nodeId,
      });
      return reply.send({ ok: true });
    },
  );

  app.delete(
    '/api/topology/nodes/:nodeId/groups/:groupId',
    { preHandler: app.requirePerm('topology:write') },
    async (request, reply) => {
      const params = z
        .object({ nodeId: z.coerce.number().int(), groupId: z.coerce.number().int() })
        .parse(request.params);
      await topology.unassignNodeFromGroup(params.nodeId, params.groupId);
      invalidateTopology();
      await auditRequest(app, request, 'topology.group.unassign', 'topology', params.groupId, {
        nodeId: params.nodeId,
      });
      return reply.send({ ok: true });
    },
  );

  // ---------- import (P1-4 / P3-3) ----------

  app.post('/api/topology/import', { preHandler: app.requirePerm('topology:write') }, async (request, reply) => {
    const body = importSchema.parse(request.body);
    let result: Awaited<ReturnType<typeof topology.importTopology>>;
    try {
      result = await topology.importTopology(body);
    } catch (err) {
      if (err instanceof Error) {
        return reply.code(400).send({ error: 'invalid_topology', message: err.message });
      }
      throw err;
    }
    await auditRequest(app, request, 'topology.import', 'topology', undefined, {
      nodes: result.nodes,
      edges: result.edges,
      groups: result.groups,
    });
    await topology.syncFromDevices();
    invalidateTopology();
    return reply.code(201).send({ ok: true, ...result });
  });

  // ---------- discovery (P2-3: job registry) ----------

  app.post(
    '/api/topology/discover-links',
    // Network-touching background job: throttle per client (P1.2).
    { preHandler: app.requirePerm('topology:write'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const cfg = getConfig();
      const snmp = snmpOptions();
      if (!snmp.enabled) {
        return reply.code(400).send({
          error: 'snmp_disabled',
          message: 'SNMP не настроен (переменная окружения SNMP_COMMUNITY) — обнаружение связей недоступно',
        });
      }
      pruneJobs();
      // One discovery at a time: refuse to start a second while one is running.
      for (const job of JOBS.values()) {
        if (job.status === 'running') {
          return reply.code(409).send({
            error: 'discovery_in_progress',
            message: 'Обнаружение связей уже выполняется',
            jobId: job.id,
          });
        }
      }
      const jobId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const job: DiscoverJob = {
        id: jobId,
        status: 'running',
        startedAt: nowIso(),
        finishedAt: null,
        lastHeartbeatAt: nowIso(),
        lldp: 0,
        mac: 0,
        created: 0,
        error: null,
      };
      JOBS.set(jobId, job);
      void (async () => {
        // P2.9: heartbeat while the discovery runs so pruneJobs can tell a
        // live (but long) run apart from a crashed one.
        const heartbeat = setInterval(() => {
          job.lastHeartbeatAt = nowIso();
        }, JOB_HEARTBEAT_MS);
        try {
          const result = await topology.discoverLinks({
            ...snmp,
            timeoutMs: cfg.DISCOVERY_PING_TIMEOUT_MS + 2500,
          });
          job.status = 'done';
          job.finishedAt = nowIso();
          job.lldp = result.candidates.filter((c) => c.kind === 'lldp').length;
          job.mac = result.candidates.filter((c) => c.kind === 'snmp').length;
          job.created = result.created;
          logger.info(result, 'link discovery done');
        } catch (err) {
          job.status = 'error';
          job.finishedAt = nowIso();
          job.error = err instanceof Error ? err.message : String(err);
          logger.error(err, 'link discovery failed');
        } finally {
          clearInterval(heartbeat);
          // Links may have been created while the job ran — always drop the
          // cached snapshot when the background job finishes (a failed run
          // changes nothing, a missed cache is harmless).
          invalidateTopology();
        }
      })();
      await auditRequest(app, request, 'topology.discover.links', 'topology', undefined, { jobId });
      return reply.code(202).send({ status: 'running', jobId, message: 'Обнаружение связей запущено (LLDP + Bridge MIB)' });
    },
  );

  app.get(
    '/api/topology/discover-links/:jobId',
    { preHandler: app.requirePerm('topology:read') },
    async (request, reply) => {
      const params = z.object({ jobId: z.string().min(1).max(64) }).parse(request.params);
      const job = JOBS.get(params.jobId);
      if (!job) return reply.code(404).send({ error: 'job not found' });
      return reply.send({
        status: job.status,
        jobId: job.id,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        lldp: job.lldp,
        mac: job.mac,
        created: job.created,
        error: job.error,
      });
    },
  );
}
