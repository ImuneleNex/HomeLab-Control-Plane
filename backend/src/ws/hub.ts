import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { verifyAccessToken } from '../security/jwt.js';
import { loadSessionUser } from '../security/userSession.js';
import { hasPermission, type Permission, type Role } from '../security/rbac.js';
import type { Db } from '../db/index.js';
import { logger } from '../logger.js';
import type { DomainEvent } from '../bus/eventBus.js';

/** How often idle sockets revalidate their session and run a ping/pong liveness check. */
const HEARTBEAT_INTERVAL_MS = 30_000;

interface WsPrincipal {
  id: number;
  username: string;
  role: Role;
  epoch: number;
  expMs: number;
}

/**
 * WebSocket hub: authenticated clients receive real-time events.
 *
 * Auth (P1.7): the access token is sent as the FIRST client message
 * `{"type":"auth","token":...}` right after the upgrade, so the JWT never
 * appears in the URL/query and cannot leak into request logs. The URL query
 * and Authorization-header fallbacks were removed: query tokens end up in
 * proxy/access logs, and the browser WebSocket API cannot set headers.
 *
 * Tokens are re-validated against the DB (P1.3): deactivated users and
 * tokens invalidated by logout / password change are rejected on the next
 * broadcast and by the periodic heartbeat, closing the socket with 4401.
 * Role changes are picked up live from the DB. Broadcasts are filtered by
 * the event's resource permission.
 */
export async function wsHub(app: FastifyInstance): Promise<void> {
  // @fastify/websocket is registered at the root (see app.ts); this plugin
  // only defines the /api/ws route.
  app.get('/api/ws', { websocket: true }, (socket) => {
    void (async () => {
      const principal = await awaitAuthMessage(socket, app.db);
      if (!principal || socket.readyState !== socket.OPEN) {
        try {
          socket.close(4401, 'unauthorized');
        } catch {
          /* already closed */
        }
        return;
      }

      let cleaned = false;
      let unsubscribe = (): void => {};
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe();
      };
      const closeWithAuthError = (): void => {
        cleanup();
        try {
          socket.close(4401, 'session invalidated');
        } catch {
          /* already closed */
        }
      };
      const stillValid = async (): Promise<boolean> => {
        if (!Number.isFinite(principal.expMs) || Date.now() >= principal.expMs) return false;
        const session = await loadSessionUser(app.db, principal.id);
        if (!session || !session.isActive || session.epoch !== principal.epoch) return false;
        // Role changes do not bump the epoch — pick up the live role so a
        // demoted admin stops receiving privileged events on the open socket.
        principal.role = session.role as Role;
        return true;
      };

      socket.send(JSON.stringify({ type: 'ws.connected', data: { user: principal.username } }));

      unsubscribe = app.bus.subscribe((event: DomainEvent) => {
        if (socket.readyState !== socket.OPEN) return;
        if (!hasPermission(principal.role, eventPermission(event))) return;
        void stillValid()
          .then((ok) => {
            if (!ok) {
              closeWithAuthError();
              return;
            }
            if (socket.readyState === socket.OPEN && hasPermission(principal.role, eventPermission(event))) {
              socket.send(JSON.stringify(event));
            }
          })
          .catch((err) => logger.debug({ err: (err as Error).message }, 'ws revalidation failed'));
      });

      let pongSeen = true;
      socket.on('pong', () => {
        pongSeen = true;
      });
      heartbeat = setInterval(() => {
        if (socket.readyState !== socket.OPEN) return;
        if (!pongSeen) {
          cleanup();
          try {
            socket.terminate();
          } catch {
            /* already closed */
          }
          return;
        }
        pongSeen = false;
        void stillValid()
          .then((ok) => {
            if (!ok) {
              closeWithAuthError();
              return;
            }
            if (socket.readyState === socket.OPEN) {
              try {
                socket.ping();
              } catch {
                /* socket closed between checks */
              }
            }
          })
          .catch((err) => logger.debug({ err: (err as Error).message }, 'ws heartbeat check failed'));
      }, HEARTBEAT_INTERVAL_MS);
      heartbeat.unref?.();

      socket.on('close', cleanup);
      socket.on('error', (err) => logger.debug({ err: (err as Error).message }, 'ws error'));
    })();
  });
}

/**
 * Broad existing domain events to roles allowed to read the matching REST
 * resource. This keeps the socket consistent with route-level RBAC and stops
 * e.g. a viewer from receiving events for a resource they cannot query.
 */
export function eventPermission(event: Pick<DomainEvent, 'type' | 'sourceType'>): Permission {
  switch (event.sourceType) {
    case 'alert':
    case 'system':
      return 'alerts:read';
    case 'device':
      return 'devices:read';
    case 'managed_host':
      return 'monitoring:read';
    case 'docker_host':
    case 'docker_container':
      return 'docker:read';
    case 'automation':
      return 'automation:read';
    case 'discovery':
      return 'devices:read';
    case 'storage':
      return 'storage:read';
    case 'topology':
      return 'topology:read';
    default:
      break;
  }
  switch (event.type.split('.')[0]) {
    case 'alert':
      return 'alerts:read';
    case 'device':
      return 'devices:read';
    case 'topology':
      return 'topology:read';
    case 'docker':
      return 'docker:read';
    case 'monitoring':
      return 'monitoring:read';
    case 'automation':
      return 'automation:read';
    case 'discovery':
      return 'devices:read';
    case 'storage':
      return 'storage:read';
    case 'audit':
      return 'audit:read';
    default:
      return 'events:read';
  }
}

/** Wait for the first client message and authenticate from `{type:'auth', token}`. */
function awaitAuthMessage(
  socket: WebSocket,
  db: Db,
  timeoutMs = 5000,
): Promise<WsPrincipal | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);
    const onMessage = (data: WebSocket.RawData) => {
      cleanup();
      try {
        const parsed = JSON.parse(data.toString()) as { type?: unknown; token?: unknown };
        if (parsed?.type === 'auth' && typeof parsed.token === 'string') {
          void verifyWsToken(parsed.token, db).then((user) => resolve(user));
        } else {
          resolve(null);
        }
      } catch {
        resolve(null);
      }
    };
    const onClose = () => {
      cleanup();
      resolve(null);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
    };
    socket.on('message', onMessage);
    socket.on('close', onClose);
  });
}

async function verifyWsToken(raw: string, db: Db): Promise<WsPrincipal | null> {
  try {
    const payload = verifyAccessToken(raw);
    const userId = Number(payload.sub);
    const session = await loadSessionUser(db, userId);
    if (!session || !session.isActive || session.epoch !== Number(payload.epoch ?? 0)) return null;
    const expMs = Number(payload.exp) * 1000;
    if (!Number.isFinite(expMs)) return null;
    return {
      id: userId,
      username: session.username,
      role: session.role as Role,
      epoch: session.epoch,
      expMs,
    };
  } catch {
    return null;
  }
}
