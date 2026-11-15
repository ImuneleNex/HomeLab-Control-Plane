import type { FastifyInstance } from 'fastify';
import { getConfig } from '../../config.js';

export async function systemRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/system/status', { preHandler: app.requirePerm('system:read') }, async (request, reply) => {
    const [users, devices, containers, hosts, alerts, events] = await Promise.all([
      app.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM users'),
      app.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM devices'),
      app.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM docker_hosts'),
      app.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM managed_hosts'),
      app.db.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM alerts WHERE status IN ('open','acknowledged')"),
      app.db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM events'),
    ]);
    await app.db.ping();
    return reply.send({
      status: 'ok',
      counts: {
        users: Number(users?.n ?? 0),
        devices: Number(devices?.n ?? 0),
        dockerHosts: Number(containers?.n ?? 0),
        managedHosts: Number(hosts?.n ?? 0),
        openAlerts: Number(alerts?.n ?? 0),
        events: Number(events?.n ?? 0),
      },
      time: new Date().toISOString(),
    });
  });

  app.get('/api/system/info', { preHandler: app.requirePerm('system:read') }, async () => {
    const cfg = getConfig();
    return {
      name: cfg.APP_NAME,
      version: pkgVersion(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      dbDriver: cfg.DB_DRIVER,
      redis: Boolean(cfg.REDIS_URL),
      uptime: process.uptime(),
    };
  });

  app.get('/api/system/capabilities', { preHandler: app.requirePerm('system:read') }, async () => {
    return {
      discovery: {
        ping: true,
        arp: true,
        reverseDns: true,
        snmp: Boolean(process.env.SNMP_COMMUNITY),
      },
      docker: true,
      monitoring: { agent: true, nodeExporter: true },
      alerting: { telegram: true, webhook: true },
      automation: true,
    };
  });
}

function pkgVersion(): string {
  return '1.0.0';
}

