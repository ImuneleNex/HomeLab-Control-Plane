import type { Db } from '../../db/index.js';
import { DevicesService } from './devices.service.js';
import type { EventsService } from '../events/events.service.js';
import { getConfig } from '../../config.js';
import { logger } from '../../logger.js';

/**
 * Periodic device status watchdog: pings known IPs and emits
 * device.online / device.offline events on transitions.
 */
export class DeviceWatchdog {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private devices: DevicesService;

  constructor(
    private db: Db,
    events: EventsService,
  ) {
    this.devices = new DevicesService(db, events);
  }

  start(): void {
    const cfg = getConfig();
    const interval = Math.max(cfg.METRICS_POLL_INTERVAL_MS, 15_000);
    this.timer = setInterval(() => {
      void this.runNow().catch((err) => logger.error(err, 'watchdog run failed'));
    }, interval);
    logger.info('device watchdog started');
  }

  async runNow(): Promise<{ scanned: number; changed: number }> {
    if (this.running) return { scanned: 0, changed: 0 };
    this.running = true;
    try {
      const before = await this.db.query<{ id: number; status: string }>('SELECT id, status FROM devices');
      await this.devices.runWatchdog();
      const changed = 0; // transitions already emitted inside runWatchdog
      return { scanned: before.length, changed };
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
