import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { verifyAccessToken } from '../security/jwt.js';
import { loadSessionUser } from '../security/userSession.js';
import type { Db } from '../db/index.js';
import { logger } from '../logger.js';
import type { DomainEvent } from '../bus/eventBus.js';

/**
 * WebSocket hub: authenticated clients receive real-time events.
 *
 * Auth (P1.7): the access token is sent as the FIRST client message
 * `{"type":"auth","token":...}` right after the upgrade, so the JWT never
 * appears in the URL/query and cannot leak into request logs. A `?token=`
 * query or Bearer header is kept as a fallback for older clients.
 *
 * Tokens are re-validated against the DB (P1.3): deactivated users and
 * tokens invalidated by logout are rejected immediately.
 */
export async function wsHub(app: FastifyInstance): Promise<void> {
  // @fastify/websocket is registered at the root (see app.ts); this plugin
  // only defines the /api/ws route.
  app.get('/api/ws', { websocket: true }, (socket, request) => {
    void (async () => {
      let user = await authenticateWs(request, app.db);
      // No token in the URL/header: wait for the first auth message.
      if (!user) user = await awaitAuthMessage(socket, app.db);
      if (!user) {
        socket.close(4401, 'unauthorized');
        return;
      }
      socket.send(JSON.stringify({ type: 'ws.connected', data: { user: user.username } }));
      const unsubscribe = app.bus.subscribe((event: DomainEvent) => {
        if (socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify(event));
        }
      });
      socket.on('close', () => unsubscribe());
      socket.on('error', (err) => logger.debug({ err: (err as Error).message }, 'ws error'));
    })();
  });
}

async function authenticateWs(request: FastifyRequest, db: Db): Promise<{ username: string; role: string } | null> {
  const queryToken = (request.query as Record<string, string>)?.token;
  const header = request.headers.authorization;
  const raw = queryToken || (header?.startsWith('Bearer ') ? header.slice(7) : undefined);
  if (!raw) return null;
  return verifyWsToken(raw, db);
}

/** Wait for the first client message and authenticate from `{type:'auth', token}`. */
function awaitAuthMessage(
  socket: WebSocket,
  db: Db,
  timeoutMs = 5000,
): Promise<{ username: string; role: string } | null> {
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

async function verifyWsToken(
  raw: string,
  db: Db,
): Promise<{ username: string; role: string } | null> {
  try {
    const payload = verifyAccessToken(raw);
    const session = await loadSessionUser(db, Number(payload.sub));
    if (!session || !session.isActive || session.epoch !== Number(payload.epoch ?? 0)) return null;
    return { username: session.username, role: session.role };
  } catch {
    return null;
  }
}
