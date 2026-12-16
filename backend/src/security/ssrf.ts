import { isIP, type LookupFunction } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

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
  const lower = host.toLowerCase().trim();

  // Hostname checks: reject obvious metadata / localhost names
  if (/^(metadata\.google\.internal|.*\.169\.254\.169\.254.*)$/.test(lower)) {
    return { blocked: true, reason: 'cloud metadata endpoint' };
  }
  // A trailing dot is the same name ('localhost.' resolves like 'localhost'),
  // and per RFC 6761 every `*.localhost` subdomain is loopback-loopback.
  const hostNoDot = lower.replace(/\.$/, '');
  if (hostNoDot === 'localhost' || hostNoDot.endsWith('.localhost')) {
    return { blocked: true, reason: 'loopback host' };
  }

  // Strip IPv6 brackets and any zone id (::1%eth0).
  let candidate = lower.replace(/^\[|\]$/g, '');
  const zone = candidate.indexOf('%');
  if (zone >= 0) candidate = candidate.slice(0, zone);

  if (candidate.includes(':')) {
    if (isIP(candidate) === 6) {
      // IPv4-mapped/compatible (::ffff:127.0.0.1, ::ffff:7f00:1 — WHATWG URL
      // normalizes the dotted form to hex): evaluate the EMBEDDED v4 literal
      // instead of letting the v6 wrapper slip past the v4 checks below.
      const mapped = /^::(?:ffff:|0:ffff:)(.+)$/.exec(candidate);
      if (mapped) {
        const inner = mapped[1]!;
        // Hex groups (::ffff:7f00:1) — checkIp decodes them; a dotted or
        // inet_aton-spelled v4 goes through the literal parser.
        if (inner.includes(':')) return checkIp(`::ffff:${inner}`);
        return checkLiteral(inner);
      }
      return checkIp(candidate);
    }
    // Not a valid IPv6 — tolerate a raw 'host:port' tail (older callers pass
    // '10.0.0.5:2375'); evaluate the part before the first colon.
    candidate = candidate.split(':')[0]!;
  }
  return checkLiteral(candidate);
}

/**
 * Evaluate an IPv4 literal in any spelling getaddrinfo/inet_aton accepts:
 * dotted-quad (a.b.c.d), short forms (a.b.c, a.b, a) and per-part decimal /
 * octal (leading 0) / hex (0x) components. `2130706433`, `0x7f.0.0.1`,
 * `127.1` and `0177.0.0.1` all resolve to 127.0.0.1 and must be treated as
 * loopback — plain string comparisons used to wave them through.
 * Plain hostnames are not literals here: they are allowed (DNS-level checks
 * happen where the connection is made).
 */
function checkLiteral(literal: string): { blocked: boolean; reason?: string } {
  if (!literal) return { blocked: false };
  if (isIP(literal) === 4) return checkIp(literal);
  const asInt = parseLegacyIpv4(literal);
  if (asInt !== null) return checkIp(intToDotted(asInt));
  return { blocked: false }; // plain hostname
}

/**
 * inet_aton parser: 1–4 dot-separated parts, each decimal / octal (leading
 * 0) / hex (0x). Every part except the last must fit in 8 bits; the last
 * part carries the remaining (32 − 8·(n−1)) host bits. Returns the unsigned
 * 32-bit value or null when the input is not such a literal.
 */
function parseLegacyIpv4(input: string): number | null {
  const parts = input.split('.');
  if (parts.length === 0 || parts.length > 4) return null;
  let value = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    const n = parsePart(parts[i]!);
    if (n === null || n > 255) return null;
    value = value * 256 + n;
  }
  const last = parsePart(parts[parts.length - 1]!);
  if (last === null) return null;
  const remainingBits = 32 - 8 * (parts.length - 1);
  if (last > 2 ** remainingBits - 1) return null;
  // value holds the high (8·(n−1)) bits; shift the low bits into place.
  // (For a single part value is 0, so the shift is a no-op by definition.)
  return ((value << remainingBits) | last) >>> 0;
}

function parsePart(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) return parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return parseInt(part.slice(1), 8);
  if (/^[0-9]+$/.test(part)) return parseInt(part, 10);
  return null;
}

function intToDotted(n: number): string {
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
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
  // IPv6
  const lower = ip.toLowerCase();
  // IPv4-mapped HEX form (::ffff:7f00:1) — decode the low 32 bits and re-check.
  const mappedHex = /^::(?:ffff:|0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return checkIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }
  if (lower === '::' || lower === '::1') {
    return { blocked: true, reason: 'loopback/link-local IPv6' };
  }
  // First 16-bit group (compressed leading `::` means the group is zero).
  const firstGroup = parseInt(lower.startsWith('::') ? '0' : (lower.split(':')[0] || '0'), 16);
  if (Number.isFinite(firstGroup)) {
    // fe80::/10 — link-local unicast spans fe80..febf, not only the fe80: prefix.
    if ((firstGroup & 0xffc0) === 0xfe80) {
      return { blocked: true, reason: 'IPv6 link-local' };
    }
    // ff00::/8 — multicast.
    if ((firstGroup & 0xff00) === 0xff00) {
      return { blocked: true, reason: 'IPv6 multicast' };
    }
  }
  return { blocked: false };
}

/** Sync subset of the URL guard: scheme + IP-literal checks, no DNS round trip.
 *  Storage-time validation (webhook/channel URLs at rest) uses this; delivery
 *  paths use the async `assertSafeUrl` below which ALSO resolves hostnames
 *  (DNS-rebinding / TOCTOU hardening). */
export function assertSafeUrlShape(raw: string): { ok: true } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'malformed URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'protocol must be http/https' };
  }
  const fast = isBlockedTarget(url.hostname);
  if (fast.blocked) return { ok: false, reason: fast.reason ?? 'blocked target' };
  return { ok: true };
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Custom resolver injection point (defaults to system DNS). */
export type DnsResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const systemResolver: DnsResolver = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

export type SafeUrlResult =
  | { ok: true; url: URL; addresses: ResolvedAddress[]; isIpLiteral: boolean }
  | { ok: false; reason: string };

/**
 * Validate a URL and resolve its hostname once. The returned addresses are
 * what the outbound connection MUST use (see `safeFetch`) so a second lookup
 * cannot be rebound to an internal target between validation and connect.
 */
export async function resolveSafeUrl(raw: string, resolve: DnsResolver = systemResolver): Promise<SafeUrlResult> {
  const shape = assertSafeUrlShape(raw);
  if (!shape.ok) return shape;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'malformed URL' };
  }
  // URL.hostname keeps the brackets around IPv6 literals ('[::1]').
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = isIP(host);
  if (literalFamily !== 0) {
    return {
      ok: true,
      url,
      addresses: [{ address: host, family: literalFamily === 6 ? 6 : 4 }],
      isIpLiteral: true,
    };
  }
  // Hostname that is not an IP literal: resolve it NOW and evaluate every
  // address the resolver returns (DNS-rebinding / TOCTOU hardening). A name
  // that resolves to a blocked address, or that fails to resolve at all, is
  // rejected — fail closed, so a transient DNS outage never reopens the hole
  // the literal checks above just closed.
  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await resolve(host);
  } catch {
    return { ok: false, reason: 'DNS resolution failed (fail-closed)' };
  }
  if (addrs.length === 0) return { ok: false, reason: 'host resolved to no addresses' };
  const addresses: ResolvedAddress[] = [];
  for (const a of addrs) {
    const r = isBlockedTarget(a.address);
    if (r.blocked) {
      return {
        ok: false,
        reason: `resolved ${a.family === 6 ? 'IPv6' : 'IPv4'} ${a.address}: ${r.reason ?? 'blocked target'}`,
      };
    }
    addresses.push({ address: a.address, family: a.family === 6 ? 6 : 4 });
  }
  return { ok: true, url, addresses, isIpLiteral: false };
}

/** Validate a URL for scraping (node_exporter / webhooks) — async, resolves hostnames (fail-closed). */
export async function assertSafeUrl(
  raw: string,
  resolve: DnsResolver = systemResolver,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const result = await resolveSafeUrl(raw, resolve);
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

export interface SafeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array;
  signal?: AbortSignal;
}

/**
 * Outbound HTTP(S) with DNS pinning and no redirect following.
 *
 * `resolveSafeUrl` resolves the hostname once and validates every address;
 * the socket's `lookup` is then replaced with a function that always returns
 * those validated addresses, so DNS rebinding between check and connect is
 * impossible. Redirects are returned as-is (3xx => `ok === false` to callers)
 * instead of being followed to an unvalidated target.
 */
export async function safeFetch(
  rawUrl: string,
  init: SafeFetchInit = {},
  resolve: DnsResolver = systemResolver,
): Promise<Response> {
  const target = await resolveSafeUrl(rawUrl, resolve);
  if (!target.ok) throw new Error(`unsafe outbound url: ${target.reason}`);
  const { url, addresses, isIpLiteral } = target;
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  const body =
    init.body === undefined
      ? undefined
      : typeof init.body === 'string'
        ? Buffer.from(init.body, 'utf8')
        : Buffer.from(init.body);
  if (body && !headers.has('content-length')) {
    headers.set('content-length', String(body.byteLength));
  }
  const lookup: LookupFunction = (_hostname, options, callback) => {
    const wantsAll = typeof options === 'object' && options !== null && options.all === true;
    if (wantsAll) {
      (callback as (err: null, addresses: ResolvedAddress[]) => void)(
        null,
        addresses.map((a) => ({ address: a.address, family: a.family })),
      );
    } else {
      (callback as (err: null, address: string, family: number) => void)(
        null,
        addresses[0]!.address,
        addresses[0]!.family,
      );
    }
  };
  const options: RequestOptions = {
    method,
    headers: Object.fromEntries(headers.entries()),
    // IP literals are connected to directly; hostnames go through the pinned
    // lookup so no extra DNS query happens at connect time.
    lookup: isIpLiteral ? undefined : lookup,
    signal: init.signal,
  };
  const requestFn = (url.protocol === 'https:' ? httpsRequest : httpRequest) as typeof httpRequest;

  return new Promise<Response>((resolveResponse, reject) => {
    const req = requestFn(url, options, (res) => {
      const status = res.statusCode ?? 0;
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else {
          responseHeaders.set(key, value);
        }
      }
      // 204/304/HEAD responses have no body (Response rejects a stream).
      const bodyAllowed = method !== 'HEAD' && status !== 204 && status !== 304 && status !== 205;
      if (!bodyAllowed) res.resume();
      const stream = bodyAllowed
        ? (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>)
        : null;
      resolveResponse(new Response(stream, { status, headers: responseHeaders }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
