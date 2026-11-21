import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';

/**
 * Robust ZodError detection. `instanceof` can fail when two copies of the zod
 * package are loaded (dual-package hazard), e.g. under some bundler/test
 * setups. Fall back to shape-checking `name` + `issues`.
 */
function isZodError(err: unknown): err is ZodError {
  if (err instanceof ZodError) return true;
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'ZodError' &&
    Array.isArray((err as { issues?: unknown }).issues)
  );
}
import { getConfig } from './config.js';
import { logger } from './logger.js';
import type { Db } from './db/index.js';
import type { EventBus } from './bus/eventBus.js';
import type { Container } from './types.js';
import authPlugin from './plugins/auth.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { userRoutes } from './modules/users/users.routes.js';
import { deviceRoutes } from './modules/devices/devices.routes.js';
import { discoveryRoutes } from './modules/discovery/discovery.routes.js';
import { topologyRoutes } from './modules/topology/topology.routes.js';
import { dockerRoutes } from './modules/docker/docker.routes.js';
import { monitoringRoutes } from './modules/monitoring/monitoring.routes.js';
import { storageRoutes } from './modules/storage/storage.routes.js';
import { alertRoutes } from './modules/alerts/alerts.routes.js';
import { automationRoutes } from './modules/automation/automation.routes.js';
import { eventsRoutes } from './modules/events/events.routes.js';
import { auditRoutes } from './modules/audit/audit.routes.js';
import { agentRoutes } from './modules/agent/agent.routes.js';
import { systemRoutes } from './modules/system/system.routes.js';
import { wsHub } from './ws/hub.js';

export interface AppDeps {
  db: Db;
  bus: EventBus;
  ctx: Container;
}

/**
 * Builds the Fastify application (no I/O side effects — safe for tests).
 */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const cfg = getConfig();
  const app = Fastify({
    loggerInstance: logger as never,
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: cfg.TRUSTED_PROXY ? true : false,
    disableRequestLogging: false,
  }) as unknown as FastifyInstance;

  // Shared context
  app.decorate('db', deps.db);
  app.decorate('bus', deps.bus);
  app.decorate('ctx', deps.ctx);

  // Security headers
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('X-XSS-Protection', '0');
    reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'");
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    return payload;
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      // same-origin or configured frontend origin
      const allowed = cfg.FRONTEND_URL;
      if (!origin || origin === allowed || /^https?:\/\/localhost/.test(origin)) {
        cb(null, true);
      } else {
        cb(new Error('CORS not allowed'), false);
      }
    },
    credentials: true,
  });

  await app.register(rateLimit, {
    global: false,
    max: 20,
    timeWindow: '1 minute',
  });

  await app.register(authPlugin);

  // Error handling MUST be registered before routes: Fastify child contexts
  // (one per `register` plugin) capture the parent's error handler at
  // registration time, so a handler set after the modules were registered
  // would never see their errors.
  app.setErrorHandler((error, request, reply) => {
    if (isZodError(error)) {
      return reply.code(400).send({
        error: 'validation_error',
        message: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    const statusCode = (error as { statusCode?: number }).statusCode ?? 500;
    const code = (error as { code?: string }).code;
    if (statusCode >= 500) {
      // Full details — including the raw DB code (e.g. 42601) — stay in the
      // logs; the client only ever sees a generic envelope (P3-5).
      logger.error(
        { err: error as Error, code, path: request.url, method: request.method },
        'unhandled error',
      );
    }
    // Known, safe-to-expose errors keep their human-readable message.
    const known = statusCode < 500;
    const requestId = request.id;
    const payload = {
      error: known ? code ?? 'error' : 'internal_error',
      message: known ? (error as Error).message : 'Внутренняя ошибка сервера',
      statusCode,
      requestId,
    };
    return reply.code(statusCode).send(payload);
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'not_found', message: `route not found: ${request.url}` });
    }
    return reply.code(404).send({ error: 'not_found' });
  });

  // Route modules
  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(deviceRoutes);
  await app.register(discoveryRoutes);
  await app.register(topologyRoutes);
  await app.register(dockerRoutes);
  await app.register(monitoringRoutes);
  await app.register(storageRoutes);
  await app.register(alertRoutes);
  await app.register(automationRoutes);
  await app.register(eventsRoutes);
  await app.register(auditRoutes);
  await app.register(agentRoutes);
  await app.register(systemRoutes);
  await app.register(wsHub);

  // Health
  app.get('/api/health', async () => ({ ok: true, time: new Date().toISOString() }));

  return app;
}
