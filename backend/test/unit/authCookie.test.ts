import { describe, expect, it } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  clearRefreshCookie,
  getRefreshCookie,
  parseCookie,
  setRefreshCookie,
} from '../../src/security/authCookie.js';

function request(protocol: 'http' | 'https', cookie?: string): FastifyRequest {
  return {
    ip: '203.0.113.5',
    protocol,
    headers: cookie ? { cookie } : {},
  } as unknown as FastifyRequest;
}

function replyWithHeader(): { reply: FastifyReply; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  const reply = {
    header(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return this;
    },
  } as unknown as FastifyReply;
  return { reply, headers };
}

describe('refresh cookie', () => {
  it('parses the refresh cookie from a Cookie header', () => {
    expect(parseCookie('a=1; hlp_refresh=tok%2Bvalue%3D; b=2', 'hlp_refresh')).toBe('tok+value=');
    expect(parseCookie('a=1', 'hlp_refresh')).toBeUndefined();
    expect(parseCookie(undefined, 'hlp_refresh')).toBeUndefined();
    expect(getRefreshCookie(request('http', 'other=x; hlp_refresh=abc'))).toBe('abc');
  });

  it('sets an HttpOnly SameSite=Strict cookie scoped to /api/auth', () => {
    const { reply, headers } = replyWithHeader();
    setRefreshCookie(request('http'), reply, 'refresh token');
    const value = headers['set-cookie']!;
    expect(value).toContain('hlp_refresh=refresh%20token');
    expect(value).toContain('HttpOnly');
    expect(value).toContain('SameSite=Strict');
    expect(value).toContain('Path=/api/auth');
    expect(value).toContain('Max-Age=2592000');
    expect(value).not.toContain('Secure');
  });

  it('marks the cookie Secure on HTTPS requests under COOKIE_SECURE=auto', () => {
    const { reply, headers } = replyWithHeader();
    setRefreshCookie(request('https'), reply, 'token');
    expect(headers['set-cookie']).toContain('Secure');
  });

  it('clears the cookie with Max-Age=0', () => {
    const { reply, headers } = replyWithHeader();
    clearRefreshCookie(request('https'), reply);
    expect(headers['set-cookie']).toContain('hlp_refresh=');
    expect(headers['set-cookie']).toContain('Max-Age=0');
    expect(headers['set-cookie']).toContain('Secure');
  });
});
