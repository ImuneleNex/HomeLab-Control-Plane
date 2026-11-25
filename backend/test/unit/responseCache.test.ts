import { describe, expect, it } from 'vitest';
import { ResponseCache } from '../../src/cache/responseCache.js';

/**
 * P3.4: the response cache is the primitive behind /api/topology and
 * /api/monitoring/overview caching — TTL expiry and invalidation must behave
 * exactly as the route handlers rely on.
 */
describe('ResponseCache (P3.4)', () => {
  it('returns undefined for a missing key', () => {
    const cache = new ResponseCache();
    expect(cache.get('missing')).toBeUndefined();
  });

  it('round-trips a value within its TTL', () => {
    const cache = new ResponseCache();
    cache.set('k', { a: 1 }, 1000);
    expect(cache.get('k')).toEqual({ a: 1 });
    expect(cache.size).toBe(1);
  });

  it('expires entries once the TTL elapses', () => {
    let now = 0;
    const cache = new ResponseCache({ now: () => now });
    cache.set('k', 'v', 1000);
    now = 999;
    expect(cache.get('k')).toBe('v');
    now = 1000; // boundary: expiresAt <= now means expired
    expect(cache.get('k')).toBeUndefined();
    expect(cache.size).toBe(0); // expired entries are dropped on read
  });

  it('invalidate removes an entry immediately', () => {
    const cache = new ResponseCache();
    cache.set('k', 'v', 60_000);
    cache.invalidate('k');
    expect(cache.get('k')).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('keeps keys independent and overwrites on re-set', () => {
    const cache = new ResponseCache();
    cache.set('a', 1, 1000);
    cache.set('b', 2, 1000);
    expect(cache.get('a')).toBe(1);
    expect(cache.get('b')).toBe(2);
    cache.set('a', 3, 1000);
    expect(cache.get('a')).toBe(3);
    expect(cache.get('b')).toBe(2);
  });

  it('a non-positive TTL removes the key', () => {
    const cache = new ResponseCache();
    cache.set('k', 'v', 1000);
    cache.set('k', 'v2', 0);
    expect(cache.get('k')).toBeUndefined();
  });
});
