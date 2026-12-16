import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuthService } from './auth.service.js';
import { auditRequest, authUser } from '../../plugins/auth.js';
import { resolveClientIp } from '../../security/clientIp.js';
import { getConfig } from '../../config.js';
import { clearRefreshCookie, getRefreshCookie, setRefreshCookie } from '../../security/authCookie.js';

const loginSchema = z.object({
  username: z.string().min(3).max(64),
  password: z.string().min(8).max(256),
});

const registerSchema = z.object({
  username: z.string().min(3).max(64).regex(/^[a-zA-Z0-9_.-]+$/),
  email: z.string().email().max(254).optional().or(z.literal('')),
  password: z.string().min(8).max(256),
});

/** Public auth response: the refresh token travels only in the HttpOnly cookie. */
function publicAuthResult<T extends { refreshToken: string; accessToken: string; user: unknown }>(
  result: T,
): { accessToken: string; user: T['user'] } {
  return { accessToken: result.accessToken, user: result.user };
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const auth = new AuthService(app.db);

  // Per-route rate limiting (brute-force / token-spray protection).
  const limited = { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } };
  const refreshLimited = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  const logoutLimited = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

  const meta = (request: FastifyRequest) => ({
    ip: resolveClientIp(request),
    userAgent: request.headers['user-agent'] ?? '',
  });

  app.post('/api/auth/login', limited, async (request, reply) => {
    const body = loginSchema.parse(request.body);
    const result = await auth.login(body.username, body.password, meta(request));
    await auditRequest(app, request, 'auth.login', 'user', result.user.id);
    setRefreshCookie(request, reply, result.refreshToken);
    reply.header('Cache-Control', 'no-store');
    return reply.send(publicAuthResult(result));
  });

  app.post('/api/auth/register', limited, async (request, reply) => {
    const body = registerSchema.parse(request.body);
    const result = await auth.register(body.username, body.password, body.email ?? '');
    await auditRequest(app, request, 'auth.register', 'user', result.user.id);
    setRefreshCookie(request, reply, result.refreshToken);
    reply.header('Cache-Control', 'no-store');
    return reply.code(201).send(publicAuthResult(result));
  });

  app.post('/api/auth/refresh', refreshLimited, async (request, reply) => {
    const token = getRefreshCookie(request) ?? '';
    const result = await auth.refresh(token, meta(request));
    await auditRequest(app, request, 'auth.refresh', 'user', result.user.id);
    setRefreshCookie(request, reply, result.refreshToken);
    reply.header('Cache-Control', 'no-store');
    return reply.send(publicAuthResult(result));
  });

  app.post('/api/auth/logout', logoutLimited, async (request, reply) => {
    const token = getRefreshCookie(request);
    if (token) await auth.logout(token);
    clearRefreshCookie(request, reply);
    await auditRequest(app, request, 'auth.logout', 'user', request.user?.id);
    return reply.send({ ok: true });
  });

  app.get(
    '/api/auth/me',
    { preHandler: app.requireAuth() },
    async (request: FastifyRequest, reply) => {
      const user = authUser(request);
      const full = await auth.getUser(user.id);
      if (!full) return reply.code(404).send({ error: 'user not found' });
      return reply.send({ user: full });
    },
  );

  app.get('/api/auth/capabilities', async () => {
    const cfg = getConfig();
    return {
      registration: cfg.ALLOW_REGISTRATION,
      providers: ['local'],
    };
  });
}
