import { logger } from '../logger.js';
import { isBlockedTarget } from '../security/ssrf.js';
import type { SnmpOptions, SnmpSessionLike } from './links.types.js';

/**
 * SNMP session creation and low-level walk/get helpers for link discovery.
 * Split out of links.ts.
 *
 * Test seam: the discovery functions normally open real net-snmp sessions,
 * but tests can swap in a fake factory that returns a scripted session.
 */

/** Create an SNMP v2c/v3 session (mirrors SnmpProbe session creation). */
export async function createSnmpSession(
  ip: string,
  opts: SnmpOptions,
): Promise<{ session: SnmpSessionLike; close(): void } | null> {
  if (!opts.enabled) return null;
  // SSRF guard (P1.4): never open an SNMP session to loopback / link-local /
  // metadata endpoints, even though private ranges are a product feature.
  const guard = isBlockedTarget(ip);
  if (guard.blocked) {
    logger.warn({ ip, reason: guard.reason }, 'blocked snmp session target');
    return null;
  }
  try {
    const snmp = await import('net-snmp');
    const timeout = opts.timeoutMs ?? 2500;
    const community = opts.community ?? 'public';
    let session: unknown;
    if (opts.v3?.user) {
      const { user, authKey, privKey } = opts.v3;
      session = snmp.createV3Session(ip, user, {
        authProtocol: authKey ? snmp.AuthProtocol.sha : undefined,
        authKey: authKey ?? '',
        privProtocol: privKey ? snmp.PrivProtocol.aes : undefined,
        privKey: privKey ?? '',
        timeouts: [timeout],
      });
    } else {
      session = snmp.createSession(ip, community, { timeout, retries: 0 });
    }
    return { session: session as SnmpSessionLike, close: () => (session as { close(): void }).close() };
  } catch (err) {
    logger.debug({ ip, err: (err as Error).message }, 'snmp session create failed');
    return null;
  }
}

export type SnmpSessionFactory = typeof createSnmpSession;

let sessionFactory: SnmpSessionFactory = createSnmpSession;

export function setSnmpSessionFactory(factory: SnmpSessionFactory): void {
  sessionFactory = factory;
}

export function resetSnmpSessionFactory(): void {
  sessionFactory = createSnmpSession;
}

/** Current factory — read by the LLDP/FDB discovery functions per call. */
export function getSnmpSessionFactory(): SnmpSessionFactory {
  return sessionFactory;
}

/** Walk a table OID, collecting (fullOid, value) rows. */
export async function walkTable(
  session: SnmpSessionLike,
  oid: string,
  timeoutMs: number,
): Promise<Array<{ oid: string; value: string }>> {
  return new Promise((resolve, reject) => {
    const rows: Array<{ oid: string; value: string }> = [];
    const timer = setTimeout(() => reject(new Error('walk timeout')), timeoutMs);
    try {
      session.walk(
        oid,
        25,
        (vbs) => {
          for (const vb of vbs) {
            rows.push({ oid: vb.oid, value: String(vb.value) });
          }
        },
        (err) => {
          clearTimeout(timer);
          if (err) reject(err as Error);
          else resolve(rows);
        },
      );
    } catch (err) {
      clearTimeout(timer);
      reject(err as Error);
    }
  });
}

export function fulfilled<T>(result: PromiseSettledResult<T> | undefined): T | undefined {
  return result && result.status === 'fulfilled' ? result.value : undefined;
}
