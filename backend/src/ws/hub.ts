import type { FastifyInstance, FastifyRequest } from 'fastify';
import { verifyAccessToken } from '../security/jwt.js';
import { logger } from '../logger.js';
import type { DomainEvent } from '../bus/eventBus.js';

/**
 * WebSocket hub: authenticated clients receive real-time events.
 * Auth via `?token=` query parameter (access token) or Bearer header.
 */
export async function wsHub(app: FastifyInstance): Promise<void> {
  await app.register(import('@fastify/websocket'), {
    options: { maxPayload: 128 * 1024 },
  });

  app.get('/api/ws', { websocket: true }, (socket, request) => {
    const user = authenticateWs(request);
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
  });
}

function authenticateWs(request: FastifyRequest): { username: string; role: string } | null {
  const queryToken = (request.query as Record<string, string>)?.token;
  const header = request.headers.authorization;
  const raw = queryToken || (header?.startsWith('Bearer ') ? header.slice(7) : undefined);
  if (!raw) return null;
  try {
    const payload = verifyAccessToken(raw);
    return { username: payload.username, role: payload.role };
  } catch {
    return null;
  }
}
