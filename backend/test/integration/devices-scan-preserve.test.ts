import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus, type EventBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { DevicesService } from '../../src/modules/devices/devices.service.js';
import type { Db } from '../../src/db/index.js';
import type { DiscoveredDevice } from '../../src/discovery/types.js';

/**
 * Regression: a discovery scan wiped manual device configuration.
 * `upsertDiscovered` overwrote device_type/os unconditionally, so a device
 * typed 'nas' from the Devices tab (type_source='manual') was reverted to
 * 'unknown' by the next signal-less scan — contradicting the provenance
 * model documented in update()/updateNode() ("lock the type so
 * classification/discovery can't revert it").
 */

/** A scan result with no classification signals (no MAC/DNS/SNMP). */
const signallessScan = (ip: string): DiscoveredDevice => ({
  ip,
  mac: '',
  hostname: '',
  vendor: '',
  deviceType: 'unknown',
  os: '',
  status: 'online',
  latencyMs: 1,
  metadata: {},
});

describe('discovery scan preserves manual device configuration', () => {
  let db: Db;
  let bus: EventBus;
  let devices: DevicesService;

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    bus = createInMemoryBus();
    devices = new DevicesService(db, new EventsService(db, bus));
  });

  afterAll(async () => {
    await bus.close();
    await db.close();
  });

  it('keeps a manual device_type and OS across a signal-less scan', async () => {
    const device = await devices.create({ ip: '10.88.0.5', deviceType: 'nas', os: 'TrueNAS' }, null);
    expect(device.typeSource).toBe('manual');
    expect(device.deviceType).toBe('nas');

    await devices.upsertDiscovered([signallessScan('10.88.0.5')], null);

    const after = await devices.get(device.id);
    expect(after?.deviceType).toBe('nas');
    expect(after?.os).toBe('TrueNAS');
    expect(after?.typeSource).toBe('manual');
    expect(after?.typeConfidence).toBe(1);
    // Status still refreshes from the scan (reachability is authoritative).
    expect(after?.status).toBe('online');
  });

  it('keeps manual provenance even when the scan has a real classification signal', async () => {
    const device = await devices.create({ ip: '10.88.0.9', deviceType: 'firewall' }, null);

    await devices.upsertDiscovered(
      [
        {
          ...signallessScan('10.88.0.9'),
          mac: 'aa:bb:cc:dd:ee:ff',
          vendor: 'Cisco',
          deviceType: 'router',
          os: 'Network OS',
          typeSource: 'oui',
          typeConfidence: 0.8,
        },
      ],
      null,
    );

    const after = await devices.get(device.id);
    expect(after?.deviceType).toBe('firewall');
    expect(after?.typeSource).toBe('manual');
    expect(after?.typeConfidence).toBe(1);
    // Non-manual fields still follow the scan.
    expect(after?.vendor).toBe('Cisco');
    expect(after?.mac).toBe('aa:bb:cc:dd:ee:ff');
  });

  it('still reclassifies devices without a manual type', async () => {
    // Discovered device (no manual override) must keep following scans.
    await devices.upsertDiscovered([signallessScan('10.88.1.1')], null);
    const created = await devices.getByIp('10.88.1.1');
    expect(created?.deviceType).toBe('unknown');

    await devices.upsertDiscovered(
      [
        {
          ...signallessScan('10.88.1.1'),
          mac: 'aa:bb:cc:11:22:33',
          vendor: 'Synology',
          deviceType: 'nas',
          typeSource: 'oui',
          typeConfidence: 0.7,
        },
      ],
      null,
    );

    const after = await devices.getByIp('10.88.1.1');
    expect(after?.deviceType).toBe('nas');
    expect(after?.typeSource).toBe('oui');
    expect(after?.typeConfidence).toBe(0.7);
  });
});
