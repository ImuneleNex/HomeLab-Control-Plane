import { describe, expect, it } from 'vitest';
import { isHttpsRequest, resolveClientIp } from '../../src/security/clientIp.js';
import type { FastifyRequest } from 'fastify';

function req(ip: string, xff?: string, extra: Record<string, string> = {}, protocol = 'http'): FastifyRequest {
  return {
    ip,
    protocol,
    headers: { ...(xff ? { 'x-forwarded-for': xff } : {}), ...extra },
  } as unknown as FastifyRequest;
}

describe('resolveClientIp (P1.1)', () => {
  it('ignores X-Forwarded-For when no trusted proxy is configured', () => {
    expect(resolveClientIp(req('192.168.1.10', '203.0.113.9'), '')).toBe('192.168.1.10');
  });

  it('uses the last XFF hop when the socket peer is a trusted proxy', () => {
    expect(resolveClientIp(req('172.20.0.2', '203.0.113.9'), '172.20.0.0/16')).toBe('203.0.113.9');
  });

  it('ignores XFF when the socket peer is NOT a trusted proxy (anti-spoofing)', () => {
    expect(resolveClientIp(req('203.0.113.5', '203.0.113.9'), '172.20.0.0/16')).toBe('203.0.113.5');
  });

  it('falls back to the peer when the XFF hop is not a valid IP', () => {
    expect(resolveClientIp(req('172.20.0.2', 'not-an-ip'), '172.20.0.0/16')).toBe('172.20.0.2');
  });

  it('falls back to the peer when no XFF header is present', () => {
    expect(resolveClientIp(req('172.20.0.2'), '172.20.0.0/16')).toBe('172.20.0.2');
  });

  it('walks XFF right-to-left, skipping trusted proxy hops', () => {
    // Forged left-most entries are ignored; the first untrusted hop walking
    // from the right is the real client.
    expect(resolveClientIp(req('172.20.0.2', '198.51.100.99, 203.0.113.9, 172.20.0.3'), '172.20.0.0/16')).toBe('203.0.113.9');
  });

  it('returns the peer when every XFF hop is a trusted proxy', () => {
    expect(resolveClientIp(req('172.20.0.2', '172.20.0.3, 172.20.0.4'), '172.20.0.0/16')).toBe('172.20.0.2');
  });

  it('trusts X-Forwarded-Proto only when the peer is a trusted proxy', () => {
    expect(isHttpsRequest(req('172.20.0.2', undefined, { 'x-forwarded-proto': 'https' }, 'http'), '172.20.0.0/16')).toBe(true);
    expect(isHttpsRequest(req('203.0.113.5', undefined, { 'x-forwarded-proto': 'https' }, 'http'), '172.20.0.0/16')).toBe(false);
    expect(isHttpsRequest(req('172.20.0.2', undefined, { 'x-forwarded-proto': 'http' }, 'http'), '172.20.0.0/16')).toBe(false);
    expect(isHttpsRequest(req('203.0.113.5', undefined, {}, 'https'), '')).toBe(true);
  });
});
