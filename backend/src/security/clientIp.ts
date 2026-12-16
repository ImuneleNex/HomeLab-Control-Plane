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
const LIST_CACHE_MAX = 100;

export function buildTrustedProxyList(cidrs: string): BlockList | null {
  const cached = listCache.get(cidrs);
  if (cached !== undefined) return cached;
  if (listCache.size >= LIST_CACHE_MAX) listCache.clear();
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

export function isTrustedProxyPeer(request: FastifyRequest, trustedProxyCidrs = getConfig().TRUSTED_PROXY): boolean {
  const trusted = buildTrustedProxyList(trustedProxyCidrs);
  if (!trusted) return false;
  const peer = request.ip;
  return trusted.check(peer, isIP(peer) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Whether the original request arrived over HTTPS. `request.protocol` is
 * derived from the socket (trustProxy is false); X-Forwarded-Proto is trusted
 * only from a configured proxy peer.
 */
export function isHttpsRequest(request: FastifyRequest, trustedProxyCidrs = getConfig().TRUSTED_PROXY): boolean {
  if (request.protocol === 'https') return true;
  if (!isTrustedProxyPeer(request, trustedProxyCidrs)) return false;
  const xfp = request.headers['x-forwarded-proto'];
  const header = Array.isArray(xfp) ? xfp[xfp.length - 1] : xfp;
  if (!header) return false;
  // A proxy chain header may be a comma-separated list; the first hop is the
  // client-facing protocol.
  return header.split(',')[0]!.trim().toLowerCase() === 'https';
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
  // Walk X-Forwarded-For right-to-left, skipping hops that are themselves
  // trusted proxies. The first untrusted hop is the client; a malformed hop
  // fails closed to the socket peer (never trust a garbage header).
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    const family = isIP(hop);
    if (family === 0) return peer;
    if (trusted.check(hop, family === 6 ? 'ipv6' : 'ipv4')) continue;
    return hop;
  }
  return peer;
}
