import Fastify, { LogController, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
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
import { compressResponses } from './plugins/compress.js';
import { resolveClientIp } from './security/clientIp.js';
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

/**
 * Parse a URL origin and allow only local dev hosts. A prefix regex such as
 * /^https?:\/\/localhost/ also matches `http://localhost.evil.com`, so the
 * hostname is compared after parsing.
 */
function isLocalDevOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  } catch {
    return false;
  }
}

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
    // Never trust proxy headers implicitly — client IP is resolved explicitly
    // from X-Forwarded-For only when the socket peer is a configured proxy
    // (see security/clientIp.ts, P1.1). Otherwise request.ip is always the
    // real TCP peer and a spoofed header cannot bypass rate limits or forge
    // audit IPs.
    trustProxy: false,
    // WebSocket auth travels in the first message (P1.7); the URL carries no
    // token, but skip logging the upgrade request path anyway to avoid any
    // token-in-query leakage into the logs.
    logController: new LogController({
      disableRequestLogging: (req) => /^\/api\/ws/.test(req.url),
    }),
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
    reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    return payload;
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      // same-origin or configured frontend origin
      const allowed = cfg.FRONTEND_URL;
      if (!origin || origin === allowed || isLocalDevOrigin(origin)) {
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
    // Key every per-route limit by the resolved client IP (P1.1): the real
    // peer, or the last X-Forwarded-For hop when the peer is trusted.
    keyGenerator: (request) => resolveClientIp(request),
  });

  await app.register(authPlugin);

  // P3.3: transparent gzip/brotli for JSON responses — registered after the
  // security headers hook so headers are set first, then the body is
  // compressed on the way out.
  await compressResponses(app);

  // WebSocket support is registered at the root so the upgrade handler and
  // the `injectWS` test helper are available on the whole instance.
  await app.register(websocket, { options: { maxPayload: 128 * 1024 } });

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
