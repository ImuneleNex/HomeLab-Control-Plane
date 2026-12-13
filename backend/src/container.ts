import type { Db } from './db/index.js';
import type { EventBus } from './bus/eventBus.js';
import { EventsService } from './modules/events/events.service.js';
import { DevicesService } from './modules/devices/devices.service.js';
import { DeviceWatchdog } from './modules/devices/watchdog.js';
import { MetricsService } from './modules/monitoring/metrics.service.js';
import { ManagedHostService } from './modules/monitoring/hosts.service.js';
import { MonitoringScheduler } from './modules/monitoring/scheduler.js';
import { StorageService } from './modules/storage/storage.service.js';
import { AlertsService } from './modules/alerts/alerts.service.js';
import { AutomationService } from './modules/automation/automation.service.js';
import { TopologyService } from './modules/topology/topology.service.js';
import type { Container } from './types.js';
import { ResponseCache, CACHE_KEYS } from './cache/responseCache.js';
import { getConfig } from './config.js';
import { logger } from './logger.js';

/**
 * Central service container. All singletons are constructed here so route
 * plugins and schedulers share one instance (timers, caches, subscriptions).
 */
export async function buildContainer(db: Db, bus: EventBus): Promise<Container> {
  const cfg = getConfig();
  const events = new EventsService(db, bus);
  const devices = new DevicesService(db, events);
  const metrics = new MetricsService(db);
  const managedHosts = new ManagedHostService(db, events);
  const storage = new StorageService(db);
  const alerts = new AlertsService(db, events, metrics, devices, storage);
  const automation = new AutomationService(db, bus, events, metrics, devices, storage, alerts);
  const topology = new TopologyService(db, events);
  const watchdog = new DeviceWatchdog(db, events);
  const scheduler = new MonitoringScheduler(db, events, managedHosts, metrics);

  // P3.4: per-instance response cache shared by the route plugins. Invalidated
  // explicitly by mutating handlers; the TTL bounds staleness for everything
  // else (background scrapes, agent ingest, other instances).
  const cache = new ResponseCache();

  const timers: NodeJS.Timeout[] = [];

  const container: Container = {
    events,
    cache,
    devices,
    metrics,
    managedHosts,
    storage,
    alerts,
    automation,
    topology,
    watchdog,
    scheduler,
    stop,
  };

  // Start background loops
  watchdog.start();
  scheduler.start();
  automation.start();
  timers.push(
    setInterval(() => {
      void alerts
        .evaluateAll()
        .then((created) => {
          if (created.length > 0) {
            void events.emit({
              type: 'alerting.evaluated',
              severity: 'info',
              sourceType: 'system',
              sourceId: 'alerting',
              message: `Проверка правил: создано алертов — ${created.length}`,
            });
          }
        })
        .catch((err) => logger.error(err, 'alert evaluation failed'));
      // P2.3: the evaluation interval comes from config, not a hardcoded 15 s.
    }, cfg.ALERT_EVALUATION_INTERVAL_MS),
  );

  // P3.2: the topology reads are read-only — this background loop keeps the
  // device→node inventory reconciled instead of doing it inside GET. A newly
  // discovered device appears on the map within TOPOLOGY_SYNC_INTERVAL_MS; the
  // short TTL cache bounds staleness in between.
  timers.push(
    setInterval(() => {
      void topology
        .syncFromDevices()
        .then((created) => {
          if (created.length > 0) cache.invalidate(CACHE_KEYS.topology);
        })
        .catch((err) => logger.error(err, 'topology sync failed'));
    }, cfg.TOPOLOGY_SYNC_INTERVAL_MS),
  );

  async function stop(): Promise<void> {
    for (const t of timers) clearInterval(t);
    watchdog.stop();
    scheduler.stop();
    await automation.stop();
  }

  return container;
}
