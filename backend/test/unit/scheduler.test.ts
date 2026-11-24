import { describe, expect, it, vi, afterEach } from 'vitest';
import { MonitoringScheduler } from '../../src/modules/monitoring/scheduler.js';

describe('MonitoringScheduler interval (P2.3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the configured METRICS_POLL_INTERVAL_MS, not a 15 s cap', async () => {
    // vitest.config sets METRICS_POLL_INTERVAL_MS=60000 — a value above the
    // old hardcoded 15000 cap, so the bug (Math.min(...,15000)) is observable.
    const { getConfig } = await import('../../src/config.js');
    const cfg = getConfig();
    expect(cfg.METRICS_POLL_INTERVAL_MS).toBeGreaterThan(15000);

    const intervals: number[] = [];
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((fn: () => void, ms?: number) => {
      if (ms !== undefined) intervals.push(ms);
      // Never actually run the loop body in this unit test.
      return { hasRef: () => true, unref: () => {}, ref: () => {} } as unknown as NodeJS.Timeout;
    });

    const scheduler = new MonitoringScheduler(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    scheduler.start();
    scheduler.stop();

    // The collection loop interval must equal the configured value (60 s),
    // and the cleanup timer is a separate 6 h interval.
    const collectionInterval = intervals.find((ms) => ms === cfg.METRICS_POLL_INTERVAL_MS);
    expect(collectionInterval).toBe(cfg.METRICS_POLL_INTERVAL_MS);
    expect(intervals).not.toContain(15000);
    spy.mockRestore();
  });
});
