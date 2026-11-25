/**
 * P3.4: tiny in-memory TTL cache for the read-heavy dashboard endpoints
 * (`/api/topology`, `/api/monitoring/overview`). One instance lives on the
 * service container so every route plugin shares it.
 *
 * Correctness model:
 * - every mutation that changes a cached payload invalidates its key in the
 *   route handler, after the DB write has committed;
 * - the TTL is a hard staleness bound for anything the explicit invalidation
 *   cannot observe (background scrapes, agent ingest, writes from another
 *   backend instance).
 */

export interface ResponseCacheOptions {
  /** Injectable clock for deterministic expiry tests. */
  now?: () => number;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

export class ResponseCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly now: () => number;

  constructor(options: ResponseCacheOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /** Returns the cached value, or undefined when the key is absent/expired. */
  get<T>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  /** Stores `value` for `ttlMs`; a non-positive TTL removes the key. */
  set(key: string, value: unknown, ttlMs: number): void {
    if (ttlMs <= 0) {
      this.entries.delete(key);
      return;
    }
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  /** Drops the entry immediately — called after every mutating request. */
  invalidate(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Cache keys for the cached read endpoints (stable across instances). */
export const CACHE_KEYS = {
  topology: 'topology',
  monitoringOverview: 'monitoring.overview',
} as const;

/**
 * TTLs: short enough that the dashboard never shows data older than a couple
 * of seconds, long enough to absorb the dashboard's poll bursts.
 */
export const CACHE_TTL = {
  topologyMs: 2000,
  overviewMs: 3000,
} as const;
