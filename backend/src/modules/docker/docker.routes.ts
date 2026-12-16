import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DockerHostService } from './docker.service.js';
import { auditRequest, authUser } from '../../plugins/auth.js';
import { logger } from '../../logger.js';

const hostSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(500).optional(),
  host: z.string().min(1).max(512),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  protocol: z.enum(['tcp', 'tls', 'socket']).default('tcp'),
  tlsCa: z.string().max(20000).optional(),
  tlsCert: z.string().max(20000).optional(),
  tlsKey: z.string().max(20000).optional(),
  // TLS certificate verification (P1.5). Default true: self-signed certs
  // require explicit opt-out per host.
  tlsRejectUnauthorized: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

const updateHostSchema = hostSchema.partial();

const idParam = z.object({ id: z.coerce.number().int() });
// cid (P1.5): either a hex container id (12–64 chars) or a docker container
// name (alnum + _ . -). Anything else — especially path separators / ".." —
// would be concatenated into the docker API path, enabling traversal.
const cidParam = z.object({
  id: z.coerce.number().int(),
  cid: z
    .string()
    .min(1)
    .max(128)
    .regex(/^(?:[0-9a-f]{12,64}|[a-zA-Z0-9][a-zA-Z0-9_.-]*)$/i),
});

const containerActionSchema = z.object({
  timeout: z.coerce.number().int().min(0).max(120).optional(),
});

// Strict query-boolean parser: z.coerce.boolean() treats the string "false"
// as truthy (Boolean("false") === true), so `?force=false` enabled force.
const queryBoolDefault = (value: boolean) =>
  z.enum(['true', 'false']).default(value ? 'true' : 'false').transform((v) => v === 'true');

const logsQuery = z.object({
  tail: z.coerce.number().int().min(1).max(5000).default(200),
  since: z.coerce.number().int().optional(),
  timestamps: queryBoolDefault(false),
});

export async function dockerRoutes(app: FastifyInstance): Promise<void> {
  const hosts = new DockerHostService(app.db, app.ctx.events);

  // ---- Host management (admin only) ----
  app.get('/api/docker/hosts', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    return reply.send({ hosts: await hosts.list() });
  });

  app.post('/api/docker/hosts', { preHandler: app.requirePerm('docker:hosts:manage') }, async (request, reply) => {
    const body = hostSchema.parse(request.body);
    const host = await hosts.create(body, authUser(request).id);
    await auditRequest(app, request, 'docker.host.create', 'docker_host', host.id, { name: host.name });
    return reply.code(201).send({ host });
  });

  app.put('/api/docker/hosts/:id', { preHandler: app.requirePerm('docker:hosts:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const body = updateHostSchema.parse(request.body);
    const host = await hosts.update(params.id, body);
    if (!host) return reply.code(404).send({ error: 'host not found' });
    await auditRequest(app, request, 'docker.host.update', 'docker_host', host.id);
    return reply.send({ host });
  });

  app.delete('/api/docker/hosts/:id', { preHandler: app.requirePerm('docker:hosts:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const ok = await hosts.remove(params.id);
    if (!ok) return reply.code(404).send({ error: 'host not found' });
    await auditRequest(app, request, 'docker.host.delete', 'docker_host', params.id);
    return reply.send({ ok: true });
  });

  app.post('/api/docker/hosts/:id/test', { preHandler: app.requirePerm('docker:hosts:manage') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    return reply.send(await hosts.testConnection(params.id));
  });

  // ---- Container introspection (readers + operators) ----
  app.get('/api/docker/hosts/:id/containers', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const q = z.object({ all: queryBoolDefault(true) }).parse(request.query);
    const docker = await hosts.clientFor(params.id);
    const containers = (await docker.listContainers({ all: q.all })) as unknown as Array<Record<string, unknown>>;
    const host = (await hosts.get(params.id))!;
    return reply.send({ host: { id: host.id, name: host.name }, containers: mapContainers(containers) });
  });

  app.get('/api/docker/hosts/:id/containers/:cid', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    try {
      const container = docker.getContainer(params.cid);
      const [info, stats] = await Promise.all([container.inspect(), container.stats({ stream: false })]);
      return reply.send({ container: { ...(info as unknown as Record<string, unknown>), stats: mapStats(stats as unknown as Record<string, unknown>) } });
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) {
        return reply.code(404).send({ error: 'container not found' });
      }
      throw err;
    }
  });

  app.get('/api/docker/hosts/:id/containers/:cid/logs', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const q = logsQuery.parse(request.query);
    const docker = await hosts.clientFor(params.id);
    const container = docker.getContainer(params.cid);
    // P2.4: `since` and `timestamps` were parsed but never forwarded to the
    // docker API — logs could not be filtered by time.
    const stream = await container.logs({
      stdout: true,
      stderr: true,
      tail: q.tail,
      since: q.since,
      timestamps: q.timestamps,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      chunks.push(buf);
      size += buf.length;
      if (size > 512_000) break;
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return reply.send({ logs: demuxDockerLogs(raw) });
  });

  app.get('/api/docker/hosts/:id/containers/:cid/stats', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    const stats = await docker.getContainer(params.cid).stats({ stream: false });
    return reply.send({ stats: mapStats(stats as unknown as Record<string, unknown>) });
  });

  // ---- Container control (operator+) ----
  const control = { preHandler: app.requirePerm('docker:control') };

  app.post('/api/docker/hosts/:id/containers/:cid/start', control, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    await docker.getContainer(params.cid).start();
    await auditRequest(app, request, 'docker.container.start', 'docker_container', params.cid);
    return reply.send({ ok: true });
  });

  app.post('/api/docker/hosts/:id/containers/:cid/stop', control, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const body = containerActionSchema.parse(request.body ?? {});
    const docker = await hosts.clientFor(params.id);
    await docker.getContainer(params.cid).stop({ t: body.timeout });
    await auditRequest(app, request, 'docker.container.stop', 'docker_container', params.cid);
    return reply.send({ ok: true });
  });

  app.post('/api/docker/hosts/:id/containers/:cid/restart', control, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const body = containerActionSchema.parse(request.body ?? {});
    const docker = await hosts.clientFor(params.id);
    await docker.getContainer(params.cid).restart({ t: body.timeout });
    await auditRequest(app, request, 'docker.container.restart', 'docker_container', params.cid);
    return reply.send({ ok: true });
  });

  app.post('/api/docker/hosts/:id/containers/:cid/pause', control, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    await docker.getContainer(params.cid).pause();
    await auditRequest(app, request, 'docker.container.pause', 'docker_container', params.cid);
    return reply.send({ ok: true });
  });

  app.post('/api/docker/hosts/:id/containers/:cid/unpause', control, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    await docker.getContainer(params.cid).unpause();
    await auditRequest(app, request, 'docker.container.unpause', 'docker_container', params.cid);
    return reply.send({ ok: true });
  });

  app.delete('/api/docker/hosts/:id/containers/:cid', control, async (request, reply) => {
    const params = cidParam.parse(request.params);
    const q = z.object({ force: queryBoolDefault(false), v: queryBoolDefault(false) }).parse(request.query);
    const docker = await hosts.clientFor(params.id);
    await docker.getContainer(params.cid).remove({ force: q.force, v: q.v });
    await auditRequest(app, request, 'docker.container.remove', 'docker_container', params.cid);
    return reply.send({ ok: true });
  });

  // ---- Images / volumes / networks ----
  app.get('/api/docker/hosts/:id/images', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    const images = await docker.listImages({ all: false });
    return reply.send({
      images: images.map((i) => ({
        id: i.Id,
        tags: i.RepoTags,
        size: i.Size,
        created: i.Created,
        labels: i.Labels,
      })),
    });
  });

  app.get('/api/docker/hosts/:id/volumes', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    const volumes = await docker.listVolumes();
    return reply.send({
      volumes: volumes.Volumes?.map((v) => ({
        name: v.Name,
        driver: v.Driver,
        mountpoint: v.Mountpoint,
        labels: v.Labels,
        scope: v.Scope,
      })) ?? [],
    });
  });

  app.get('/api/docker/hosts/:id/networks', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    const networks = await docker.listNetworks();
    return reply.send({
      networks: networks.map((n) => ({
        id: n.Id,
        name: n.Name,
        driver: n.Driver,
        scope: n.Scope,
        internal: n.Internal,
        containers: n.Containers ? Object.keys(n.Containers).length : 0,
      })),
    });
  });

  app.get('/api/docker/hosts/:id/info', { preHandler: app.requirePerm('docker:read') }, async (request, reply) => {
    const params = idParam.parse(request.params);
    const docker = await hosts.clientFor(params.id);
    const info = await docker.info();
    return reply.send({
      info: {
        name: info.Name,
        version: info.ServerVersion,
        os: `${info.OperatingSystem} / ${info.OSType} ${info.Architecture}`,
        cpus: info.NCPU,
        memoryBytes: info.MemTotal,
        images: info.Images,
        containers: info.Containers,
        running: info.ContainersRunning,
        storageDriver: info.Driver,
      },
    });
  });
}

interface DockerContainerSummary {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: number;
  ports: Array<{ ip: string; private: number; public: number; type: string }>;
  labels: Record<string, string>;
  restartCount: number;
}

function mapContainers(list: Array<Record<string, unknown>>): DockerContainerSummary[] {
  return list.map((c) => ({
    id: String(c.Id),
    name: String((c.Names as string[])?.[0] ?? '').replace(/^\//, ''),
    image: String(c.Image ?? ''),
    state: String(c.State ?? ''),
    status: String(c.Status ?? ''),
    created: Number(c.Created ?? 0),
    ports: Array.isArray(c.Ports)
      ? (c.Ports as Array<Record<string, unknown>>).map((p) => ({
          ip: String(p.IP ?? ''),
          private: Number(p.PrivatePort ?? 0),
          public: p.PublicPort === undefined || p.PublicPort === null ? 0 : Number(p.PublicPort),
          type: String(p.Type ?? ''),
        }))
      : [],
    labels: (c.Labels as Record<string, string>) ?? {},
    restartCount: Number(c.RestartCount ?? 0),
  }));
}

function mapStats(stats: Record<string, unknown>): Record<string, unknown> {
  const cpu = computeCpuPercent(stats);
  const mem = stats.memory_stats as Record<string, unknown> | undefined;
  const net = stats.networks as Record<string, { rx_bytes?: number; tx_bytes?: number }> | undefined;
  const memUsage = Number(mem?.usage ?? 0);
  const memLimit = Number(mem?.limit ?? 0);
  let netIn = 0;
  let netOut = 0;
  if (net) {
    for (const iface of Object.values(net)) {
      netIn += Number(iface.rx_bytes ?? 0);
      netOut += Number(iface.tx_bytes ?? 0);
    }
  }
  const blk = (stats.blkio_stats as Record<string, unknown> | undefined)
    ?.io_service_bytes_recursive as Array<Record<string, unknown>> | undefined;
  const blockRead = Array.isArray(blk) ? blk.reduce((s, v) => s + Number(v.value ?? 0), 0) : 0;
  return {
    cpuPercent: Number(cpu.toFixed(2)),
    memUsage,
    memLimit,
    memPercent: memLimit > 0 ? Number(((memUsage / memLimit) * 100).toFixed(2)) : 0,
    netIn,
    netOut,
    blockRead,
    blockWrite: 0,
    pids: Number(((stats.pids_stats as Record<string, unknown> | undefined)?.current) ?? 0),
    collectedAt: new Date().toISOString(),
  };
}

/** CPU % from docker stats (per-container, normalized to one CPU). */
function computeCpuPercent(stats: Record<string, unknown>): number {
  const cpu = stats.cpu_stats as Record<string, unknown> | undefined;
  const prev = stats.precpu_stats as Record<string, unknown> | undefined;
  if (!cpu || !prev) return 0;
  const cpuDelta = Number((cpu.cpu_usage as Record<string, unknown>)?.total_usage ?? 0) - Number((prev.cpu_usage as Record<string, unknown>)?.total_usage ?? 0);
  const sysDelta = Number(cpu.system_cpu_usage ?? 0) - Number(prev.system_cpu_usage ?? 0);
  const online = Number(cpu.online_cpus ?? 1);
  if (sysDelta <= 0 || cpuDelta <= 0) return 0;
  return (cpuDelta / sysDelta) * online * 100;
}

/**
 * Docker log streams are framed with 8-byte headers (stream type + length)
 * when multiplexed. Strip them so logs read as plain text.
 */
function demuxDockerLogs(raw: string): string {
  if (raw.length < 8 || !/^[\x00\x01\x02]/.test(raw)) return raw;
  const buf = Buffer.from(raw, 'utf8');
  const out: Buffer[] = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const size = buf.readUInt32BE(offset + 4);
    const end = offset + 8 + size;
    if (end > buf.length) break;
    out.push(buf.subarray(offset + 8, end));
    offset = end;
  }
  return Buffer.concat(out).toString('utf8');
}

export { logger };
