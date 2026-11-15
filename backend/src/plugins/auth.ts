import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { verifyAccessToken } from '../security/jwt.js';
import { hasPermission, type Permission, type Role } from '../security/rbac.js';

export interface AuthUser {
  id: number;
  username: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

/**
 * Authentication plugin: parses and verifies the Bearer JWT on every request.
 * Adds `request.user` and helper hooks: requireAuth / requirePerm.
 */
export default fp(async (app: FastifyInstance) => {
  app.decorateRequest('user', undefined);

  app.addHook('onRequest', async (request) => {
    const header = request.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      request.user = undefined;
      return;
    }
    const token = header.slice(7);
    try {
      const payload = verifyAccessToken(token);
      request.user = {
        id: Number(payload.sub),
        username: payload.username,
        role: payload.role as Role,
      };
    } catch {
      request.user = undefined;
    }
  });

  // NOTE: these preHandlers must return a Promise. Fastify treats a plain
  // function as callback-style (request, reply, done): when authorization
  // PASSES the function returns `undefined` without calling `done`, which
  // makes Fastify wait forever. Returning an async function avoids the trap.
  app.decorate('requireAuth', function requireAuth(): (req: FastifyRequest) => Promise<void> {
    return async (req: FastifyRequest) => {
      if (!req.user) {
        const err = new Error('Unauthorized') as Error & { statusCode?: number; code?: string };
        err.statusCode = 401;
        err.code = 'UNAUTHORIZED';
        throw err;
      }
    };
  });

  app.decorate('requirePerm', function requirePerm(permission: Permission) {
    return async (req: FastifyRequest): Promise<void> => {
      if (!req.user) {
        const err = new Error('Unauthorized') as Error & { statusCode?: number; code?: string };
        err.statusCode = 401;
        err.code = 'UNAUTHORIZED';
        throw err;
      }
      if (!hasPermission(req.user.role, permission)) {
        const err = new Error(`Forbidden: requires ${permission}`) as Error & {
          statusCode?: number;
          code?: string;
        };
        err.statusCode = 403;
        err.code = 'FORBIDDEN';
        throw err;
      }
    };
  });
});

declare module 'fastify' {
  interface FastifyInstance {
    requireAuth(): (req: FastifyRequest) => Promise<void>;
    requirePerm(permission: Permission): (req: FastifyRequest) => Promise<void>;
  }
}

/** Attach request context for audit logging. */
export function requestContext(request: FastifyRequest) {
  return {
    ip: request.ip,
    userAgent: request.headers['user-agent'] ?? '',
  };
}

export function authUser(request: FastifyRequest): AuthUser {
  const user = request.user;
  if (!user) throw new Error('Unauthorized');
  return user;
}

export async function auditRequest(
  app: FastifyInstance,
  request: FastifyRequest,
  action: string,
  resourceType: string,
  resourceId?: string | number,
  details?: Record<string, unknown>,
): Promise<void> {
  const { AuditService } = await import('../modules/audit/audit.service.js');
  const audit = new AuditService(app.db);
  await audit.record({
    userId: request.user?.id,
    action,
    resourceType,
    resourceId: resourceId === undefined ? undefined : String(resourceId),
    ip: request.ip,
    userAgent: request.headers['user-agent'],
    details,
  });
}

export { fp };
