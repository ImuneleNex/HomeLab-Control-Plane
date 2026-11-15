import type { Db } from '../../db/index.js';
import type { EventsService } from '../events/events.service.js';
import { ManagedHostService } from './hosts.service.js';
import { MetricsService } from './metrics.service.js';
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
    const interval = setInterval(() => {
      loop().catch((err) => logger.error(err, 'scheduled collection failed'));
    }, Math.min(cfg.METRICS_POLL_INTERVAL_MS, 15000));
    this.timers.push(interval);
    // retention cleanup every 6h
    const cleanup = setInterval(() => {
      this.metrics
        .cleanupOlderThan(cfg.METRICS_RETENTION_DAYS)
        .then((removed) => logger.info({ removed }, 'metrics retention cleanup'))
        .catch((err) => logger.error(err, 'retention cleanup failed'));
    }, 6 * 3600_000);
    this.timers.push(cleanup);
    logger.info('monitoring scheduler started');
  }

  async collectOnce(): Promise<number> {
    const hosts = await this.hosts.enabled();
    let scraped = 0;
    for (const host of hosts) {
      if (host.hostType !== 'node_exporter') continue;
      try {
        const url = host.agentUrl || `http://${host.address}:9100/metrics`;
        const check = assertSafeUrl(url);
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
