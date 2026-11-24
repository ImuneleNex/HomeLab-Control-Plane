import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
      revision: gitRevision(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      dbDriver: cfg.DB_DRIVER,
      redis: Boolean(cfg.REDIS_URL),
      uptime: process.uptime(),
    };
  });

  app.get('/api/system/capabilities', { preHandler: app.requirePerm('system:read') }, async () => {
    const cfg = getConfig();
    return {
      discovery: {
        ping: true,
        arp: true,
        reverseDns: true,
        snmp: Boolean(cfg.SNMP_COMMUNITY),
      },
      docker: true,
      monitoring: { agent: true, nodeExporter: true },
      alerting: { telegram: true, webhook: true },
      automation: true,
    };
  });
}

/**
 * P2.13: real package version + git revision, read once at module load.
 * package.json is located by walking up from this file (works in both the
 * `src/` and the compiled `dist/` tree). Git is best-effort: not every
 * deployment ships a .git directory.
 */
const PKG_VERSION = readPkgVersion();
const GIT_REVISION = readGitRevision();

function pkgVersion(): string {
  return PKG_VERSION;
}

function gitRevision(): string {
  return GIT_REVISION;
}

function findPackageJsonVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string };
      if (typeof pkg.version === 'string') return pkg.version;
    } catch {
      // not this directory — keep walking up
    }
    dir = join(dir, '..');
  }
  return '0.0.0';
}

function readPkgVersion(): string {
  try {
    return findPackageJsonVersion();
  } catch {
    return '0.0.0';
  }
}

function readGitRevision(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
  } catch {
    return '';
  }
}

