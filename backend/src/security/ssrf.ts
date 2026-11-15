import { isIP } from 'node:net';

/**
 * SSRF guard for outbound connections initiated by the server
 * (node_exporter scrapes, webhook notifications, docker TCP endpoints).
 *
 * Strategy for a self-hosted homelab product: private ranges are ALLOWED
 * (that is the product's purpose), but we block:
 *   - link-local 169.254.0.0/16 (includes cloud metadata 169.254.169.254)
 *   - loopback 127.0.0.0/8 and ::1 (server must not talk to itself via user input)
 *   - multicast / unspecified addresses
 *
 * Admin-only endpoints create outbound targets, so a viewer/operator cannot
 * abuse them. All blocked attempts are logged as audit events.
 */

export function isBlockedTarget(host: string): { blocked: boolean; reason?: string } {
  if (!host) return { blocked: true, reason: 'empty host' };
  const lower = host.toLowerCase();

  // Hostname checks: reject obvious metadata / localhost names
  if (/^(metadata\.google\.internal|.*\.169\.254\.169\.254.*)$/.test(lower)) {
    return { blocked: true, reason: 'cloud metadata endpoint' };
  }
  if (lower === 'localhost' || lower === '::1') {
    return { blocked: true, reason: 'loopback host' };
  }

  // IPv6 literal (bracketed or bare)
  if (lower.includes(':') && !lower.includes('.')) {
    const ipv6 = lower.replace(/^\[|\]$/g, '').split('%')[0]!;
    const family = isIP(ipv6);
    if (family !== 6) return { blocked: false };
    return checkIp(ipv6);
  }
  // Extract an IP literal if the host is an IP:port or bare IP
  const ipPart = lower.split(':')[0]!;
  const family = isIP(ipPart);
  if (family === 0) return { blocked: false }; // hostname — resolved later
  return checkIp(ipPart);
}

function checkIp(ip: string): { blocked: boolean; reason?: string } {
  const parts = ip.split('.').map(Number);
  if (parts.length === 4) {
    const [a, b] = parts as [number, number, number, number];
    if (a === 127) return { blocked: true, reason: 'loopback' };
    if (a === 169 && b === 254) return { blocked: true, reason: 'link-local / metadata' };
    if (a === 0 || a === 255) return { blocked: true, reason: 'unspecified/broadcast' };
    if (a >= 224 && a <= 239) return { blocked: true, reason: 'multicast' };
    return { blocked: false };
  }
  // IPv6: block loopback and link-local
  const lower = ip.toLowerCase();
  if (lower === '::' || lower.startsWith('fe80:') || lower === '::1') {
    return { blocked: true, reason: 'loopback/link-local IPv6' };
  }
  return { blocked: false };
}

/** Validate a URL for scraping (node_exporter / webhooks). */
export function assertSafeUrl(raw: string): { ok: true } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'malformed URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'protocol must be http/https' };
  }
  const r = isBlockedTarget(url.hostname);
  if (r.blocked) return { ok: false, reason: r.reason ?? 'blocked target' };
  return { ok: true };
}
