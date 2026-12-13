import type { Db } from '../../db/index.js';
import type { EventsService } from '../events/events.service.js';
import { ManagedHostService } from './hosts.service.js';
import { MetricsService } from './metrics.service.js';
import { AuditService } from '../audit/audit.service.js';
import { mapNodeExporterSamples, scrapeNodeExporter, type ParsedSeries } from './collector.js';
import { assertSafeUrl } from '../../security/ssrf.js';
import { getConfig } from '../../config.js';
import { logger } from '../../logger.js';

/**
 * Collector loop: scrapes node_exporter hosts on their configured interval.
 * Agent-type hosts push metrics themselves and are not scraped.
 *
 * Keeps per-host counter deltas in memory for rate computations.
 */
export class MonitoringScheduler {
  private timers: NodeJS.Timeout[] = [];
  private prevCounters = new Map<number, Record<string, number>>();
  /**
   * Single-flight guard: a slow scrape cycle (several unreachable hosts,
   * 5 s timeout each) used to overlap with the next interval tick or a
   * manual POST /collect — two concurrent collectOnce() calls raced on the
   * shared prevCounters map and ingested duplicate samples computed from the
   * same baselines. Overlapping runs are now dropped instead.
   */
  private collecting = false;

  constructor(
    private db: Db,
    private events: EventsService,
    private hosts: ManagedHostService,
    private metrics: MetricsService,
  ) {}

  start(): void {
    const cfg = getConfig();
    const loop = async () => {
      await this.collectOnce();
    };
    // P2.3: respect the configured interval exactly — capping it at 15 s
    // inverted the operator's intent for longer poll periods.
    const interval = setInterval(() => {
      loop().catch((err) => logger.error(err, 'scheduled collection failed'));
    }, cfg.METRICS_POLL_INTERVAL_MS);
    this.timers.push(interval);
    // retention cleanup every 6h: metrics, events and audit logs (P2.17).
    const cleanup = setInterval(() => {
      const run = async () => {
        const metrics = await this.metrics.cleanupOlderThan(cfg.METRICS_RETENTION_DAYS);
        const events = await this.events.purgeOlderThan(cfg.EVENTS_RETENTION_DAYS);
        const audit = await new AuditService(this.db).purgeOlderThan(cfg.AUDIT_RETENTION_DAYS);
        logger.info({ metrics, events, audit }, 'retention cleanup');
      };
      run().catch((err) => logger.error(err, 'retention cleanup failed'));
    }, 6 * 3600_000);
    this.timers.push(cleanup);
    logger.info('monitoring scheduler started');
  }

  async collectOnce(): Promise<number> {
    if (this.collecting) {
      logger.warn('collection already in progress — skipping overlapping run');
      return 0;
    }
    this.collecting = true;
    try {
      return await this.collectAll();
    } finally {
      this.collecting = false;
    }
  }

  private async collectAll(): Promise<number> {
    const hosts = await this.hosts.enabled();
    let scraped = 0;
    for (const host of hosts) {
      if (host.hostType !== 'node_exporter') continue;
      try {
        const url = host.agentUrl || `http://${host.address}:9100/metrics`;
        const check = await assertSafeUrl(url);
        if (!check.ok) throw new Error(`unsafe target: ${check.reason}`);
        const series: ParsedSeries[] = await scrapeNodeExporter(url);
        const prev = this.prevCounters.get(host.id) ?? {};
        const samples = mapNodeExporterSamples(series, prev, Date.now());
        this.prevCounters.set(host.id, prev);
        await this.metrics.ingest(host.id, samples);
        await this.hosts.markOk(host.id);
        scraped++;
      } catch (err) {
        const message = (err as Error).message;
        await this.hosts.markError(host.id, message);
        logger.warn({ host: host.name, err: message }, 'node_exporter scrape failed');
        await this.events.emit({
          type: 'monitoring.scrape_failed',
          severity: 'warning',
          sourceType: 'managed_host',
          sourceId: host.id,
          message: `Не удалось собрать метрики с ${host.name}: ${message}`,
        });
      }
    }
    return scraped;
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}
