import { describe, expect, it } from 'vitest';
import { isDiscoveryJobExpired } from '../../src/modules/topology/topology.routes.js';

type DiscoverJob = Parameters<typeof isDiscoveryJobExpired>[0];

const MIN = 60_000;

function job(overrides: Partial<DiscoverJob> = {}): DiscoverJob {
  const now = Date.now();
  return {
    id: 'test-job',
    status: 'running',
    startedAt: new Date(now - MIN).toISOString(),
    finishedAt: null,
    lastHeartbeatAt: new Date(now - MIN).toISOString(),
    lldp: 0,
    mac: 0,
    created: 0,
    error: null,
    ...overrides,
  };
}

describe('discovery job expiry (P2.9)', () => {
  const cutoff = Date.now() - 10 * MIN;

  it('expires finished jobs older than the TTL', () => {
    expect(
      isDiscoveryJobExpired(
        job({ status: 'done', finishedAt: new Date(Date.now() - 20 * MIN).toISOString() }),
        cutoff,
      ),
    ).toBe(true);
    expect(
      isDiscoveryJobExpired(
        job({ status: 'done', finishedAt: new Date(Date.now() - MIN).toISOString() }),
        cutoff,
      ),
    ).toBe(false);
  });

  it('expires a running job whose heartbeat is stale (crashed discovery)', () => {
    const stale = new Date(Date.now() - 20 * MIN).toISOString();
    expect(isDiscoveryJobExpired(job({ startedAt: stale, lastHeartbeatAt: stale }), cutoff)).toBe(true);
  });

  it('keeps a running job with a fresh heartbeat', () => {
    expect(
      isDiscoveryJobExpired(
        job({
          startedAt: new Date(Date.now() - 20 * MIN).toISOString(),
          lastHeartbeatAt: new Date(Date.now() - MIN).toISOString(),
        }),
        cutoff,
      ),
    ).toBe(false);
  });
});
