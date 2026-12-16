import type { FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '../config.js';
import { isHttpsRequest } from './clientIp.js';

/**
 * Refresh tokens live in an HttpOnly cookie scoped to the auth endpoints —
 * never in localStorage or a JS-readable response body. The cookie path is
 * narrow so it is not attached to ordinary API calls.
 */
export const REFRESH_COOKIE_NAME = 'hlp_refresh';
export const REFRESH_COOKIE_PATH = '/api/auth';

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

export function getRefreshCookie(request: FastifyRequest): string | undefined {
  const header = request.headers.cookie;
  const joined = Array.isArray(header) ? header.join('; ') : header;
  const value = parseCookie(joined, REFRESH_COOKIE_NAME);
  return value ? value : undefined;
}

function cookieSecure(request: FastifyRequest): boolean {
  // Default 'auto': Secure only when the client-facing request is HTTPS
  // (direct TLS or a trusted reverse proxy's X-Forwarded-Proto). This keeps
  // local HTTP deployments working without weakening HTTPS ones.
  const mode = getConfig().COOKIE_SECURE;
  if (mode === 'true') return true;
  if (mode === 'false') return false;
  return isHttpsRequest(request);
}

function serializeRefreshCookie(
  value: string,
  request: FastifyRequest,
  maxAgeSeconds: number,
): string {
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(value)}`,
    `Path=${REFRESH_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (cookieSecure(request)) parts.push('Secure');
  return parts.join('; ');
}

export function setRefreshCookie(request: FastifyRequest, reply: FastifyReply, token: string): void {
  reply.header('Set-Cookie', serializeRefreshCookie(token, request, getConfig().JWT_REFRESH_TTL));
}

export function clearRefreshCookie(request: FastifyRequest, reply: FastifyReply): void {
  reply.header('Set-Cookie', serializeRefreshCookie('', request, 0));
}
