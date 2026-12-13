import type { Db } from './db/index.js';
import type { EventBus } from './bus/eventBus.js';
import type { EventsService } from './modules/events/events.service.js';
import type { DevicesService } from './modules/devices/devices.service.js';
import type { DeviceWatchdog } from './modules/devices/watchdog.js';
import type { MetricsService } from './modules/monitoring/metrics.service.js';
import type { ManagedHostService } from './modules/monitoring/hosts.service.js';
import type { MonitoringScheduler } from './modules/monitoring/scheduler.js';
import type { StorageService } from './modules/storage/storage.service.js';
import type { AlertsService } from './modules/alerts/alerts.service.js';
import type { AutomationService } from './modules/automation/automation.service.js';
import type { TopologyService } from './modules/topology/topology.service.js';
import type { ResponseCache } from './cache/responseCache.js';

/** Central service container attached to every Fastify instance. */
export interface Container {
  events: EventsService;
  cache: ResponseCache;
  devices: DevicesService;
  metrics: MetricsService;
  managedHosts: ManagedHostService;
  storage: StorageService;
  alerts: AlertsService;
  automation: AutomationService;
  topology: TopologyService;
  watchdog: DeviceWatchdog;
  scheduler: MonitoringScheduler;
  stop(): Promise<void>;
}

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    bus: EventBus;
    ctx: Container;
  }
}
