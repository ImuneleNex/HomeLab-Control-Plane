import { BlockList, isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import { getConfig } from '../config.js';

/**
 * Client IP resolution (P1.1).
 *
 * Fastify runs with `trustProxy: false`, so `request.ip` is always the direct
 * TCP peer — a spoofed `X-Forwarded-For` can never change it. The only entity
 * that may legitimately forward the header is a configured trusted proxy, so
 * we use the header only when the *socket peer itself* matches the
 * `TRUSTED_PROXY` CIDR list.
 *
 * Returns the effective client IP: the right-most hop of `X-Forwarded-For`
 * for trusted proxies, otherwise the socket peer.
 */

const listCache = new Map<string, BlockList | null>();

export function buildTrustedProxyList(cidrs: string): BlockList | null {
  const cached = listCache.get(cidrs);
  if (cached !== undefined) return cached;
  const list = new BlockList();
  const entries = cidrs
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    listCache.set(cidrs, null);
    return null;
  }
  for (const entry of entries) {
    const [addr, prefix] = entry.split('/') as [string, string | undefined];
    if (!addr) continue;
    const family = isIP(addr) === 6 ? 'ipv6' : 'ipv4';
    try {
      if (prefix) list.addSubnet(addr, Number(prefix), family);
      else list.addAddress(addr, family);
    } catch {
      // Skip malformed entries; a bad CIDR must not take the whole list down.
    }
  }
  listCache.set(cidrs, list);
  return list;
}

export function resolveClientIp(request: FastifyRequest, trustedProxyCidrs = getConfig().TRUSTED_PROXY): string {
  const peer = request.ip;
  const trusted = buildTrustedProxyList(trustedProxyCidrs);
  if (!trusted) return peer;
  if (!trusted.check(peer, isIP(peer) === 6 ? 'ipv6' : 'ipv4')) return peer;

  const xff = request.headers['x-forwarded-for'];
  const header = Array.isArray(xff) ? xff[xff.length - 1] : xff;
  if (!header) return peer;
  const hops = header
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const last = hops[hops.length - 1];
  if (!last || isIP(last) === 0) return peer;
  return last;
}
