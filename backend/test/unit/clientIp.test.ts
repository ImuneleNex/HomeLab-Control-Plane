import { describe, expect, it } from 'vitest';
import { resolveClientIp } from '../../src/security/clientIp.js';
import type { FastifyRequest } from 'fastify';

function req(ip: string, xff?: string): FastifyRequest {
  return {
    ip,
    headers: xff ? { 'x-forwarded-for': xff } : {},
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
});
