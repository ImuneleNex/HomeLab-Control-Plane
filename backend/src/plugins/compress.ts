import type { FastifyInstance, FastifyReply } from 'fastify';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';

/**
 * Response compression (P3.3).
 *
 * A dependency-free `onSend` hook that gzip/brotli-compresses JSON/text
 * responses on the fly. Large dashboard payloads (/api/topology,
 * /api/monitoring/overview, /api/events) shrink 10-20× on the wire without
 * adding a dependency or touching any route handler.
 *
 * Rules (conservative by design):
 *  - only compressible content types (JSON, text, XML, form data);
 *  - only payloads ≥ 1 KB — tiny responses would add latency, not remove it;
 *  - only when the client advertises the encoding (never force-compress);
 *  - never double-compress: skip if the reply already has Content-Encoding;
 *  - only when compression actually shrinks the payload;
 *  - streams are passed through untouched (WebSocket/SSE-style responses).
 *
 * Encoding preference follows the client: brotli (best ratio) → gzip →
 * deflate. The server never decompresses client input here, so there is no
 * decompression-bomb surface; the global rate limit still applies.
 */

/** Compress payloads of at least this many bytes. */
const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE = /^text\/|\/(?:json|javascript|xml|x-www-form-urlencoded)\b/i;

export async function compressResponses(app: FastifyInstance): Promise<void> {
  app.addHook('onSend', async (_request, reply, payload) => {
    if (payload === null || payload === undefined) return payload;
    // Streams are not buffered — leave them as-is.
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    // Already compressed (e.g. a route serving pre-built assets).
    if (reply.getHeader('content-encoding')) return payload;

    const type = String(reply.getHeader('content-type') ?? '');
    if (!COMPRESSIBLE.test(type)) return payload;

    // Advertise the encoding so any intermediary cache keys on it.
    appendVary(reply);

    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
    if (body.length < MIN_COMPRESS_BYTES) return payload;

    const accepted = String(_request.headers['accept-encoding'] ?? '').toLowerCase();
    let compressed: Buffer | null = null;
    let encoding = '';
    if (accepted.includes('br')) {
      compressed = brotliCompressSync(body);
      encoding = 'br';
    } else if (accepted.includes('gzip')) {
      compressed = gzipSync(body);
      encoding = 'gzip';
    } else if (accepted.includes('deflate')) {
      compressed = deflateSync(body);
      encoding = 'deflate';
    }
    if (!compressed || compressed.length >= body.length) return payload;

    reply.header('content-encoding', encoding);
    return compressed;
  });
}

/** Append Accept-Encoding to an existing Vary header instead of overwriting it. */
function appendVary(reply: FastifyReply): void {
  const existing = reply.getHeader('vary');
  const value = Array.isArray(existing) ? existing.join(', ') : String(existing ?? '');
  reply.header('vary', value ? `${value}, Accept-Encoding` : 'Accept-Encoding');
}
