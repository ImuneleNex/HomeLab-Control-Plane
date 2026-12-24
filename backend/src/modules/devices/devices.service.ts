import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { chunkArr } from '../../utils/arrays.js';
import type { EventsService } from '../events/events.service.js';
import { lookupVendor, normalizeMac } from '../../discovery/oui.js';
import { classifyDevice } from '../../discovery/classify.js';
import { inferOs } from '../../discovery/inference.js';
import type { DiscoveredDevice, DeviceStatus, DeviceType } from '../../discovery/types.js';
import { PingProbe } from '../../discovery/ping.js';
import { SystemExecutor, type Executor } from '../../discovery/executor.js';
import { reverseLookup } from '../../discovery/dns.js';
import { deriveSubnet } from '../topology/topology.mappers.js';
import { logger } from '../../logger.js';

export interface DeviceRecord {
  id: number;
  name: string;
  ip: string;
  mac: string;
  hostname: string;
  vendor: string;
  deviceType: DeviceType;
  os: string;
  status: DeviceStatus;
  source: 'discovered' | 'manual';
  notes: string;
  isManaged: boolean;
  isMonitored: boolean;
  model: string;
  typeSource: string;
  typeConfidence: number;
  subnet: string;
  metadata: Record<string, unknown>;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDeviceInput {
  name?: string;
  ip: string;
  mac?: string;
  hostname?: string;
  deviceType?: DeviceType;
  os?: string;
  model?: string;
  notes?: string;
  subnet?: string;
  isManaged?: boolean;
  isMonitored?: boolean;
}

export interface DeviceUpdateInput {
  name?: string;
  ip?: string;
  mac?: string;
  hostname?: string;
  deviceType?: DeviceType;
  os?: string;
  vendor?: string;
  model?: string;
  notes?: string;
  subnet?: string;
  isManaged?: boolean;
  isMonitored?: boolean;
}

const OFFLINE_AFTER_MS = 5 * 60 * 1000;

export class DevicesService {
  /**
   * Last successful probe time per device (epoch ms), engine-local. The
   * offline grace period is measured from the last SUCCESSFUL ping, not from
   * the last status transition: `last_seen_at` in the DB is only written on
   * transitions (and by discovery scans), so the old check flipped a
   * long-online device to 'offline' on its very first failed probe.
   */
  private lastProbeOk = new Map<number, number>();

  constructor(
    private db: Db,
    private events: EventsService,
    /** Injectable for tests (fake ping executor); defaults to the system `ping`. */
    private executor: Executor = new SystemExecutor(),
  ) {}

  /** Merge discovered devices into the inventory (upsert by IP). */
  async upsertDiscovered(devices: DiscoveredDevice[], byUserId?: number): Promise<number> {
    if (devices.length === 0) return 0;
    const now = nowIso();
    // P3.1: resolve existing rows for the WHOLE batch with one `IN (...)` query
    // instead of a SELECT per device (the old loop did 2×N round trips).
    const idByIp = new Map<string, number>();
    const uniqueIps = [...new Set(devices.map((d) => d.ip))];
    for (const ips of chunkArr(uniqueIps, 500)) {
      const rows = await this.db.query<{ id: number; ip: string }>(
        `SELECT id, ip FROM devices WHERE ip IN (${ips.map(() => '?').join(',')})`,
        ips,
      );
      for (const r of rows) idByIp.set(String(r.ip), Number(r.id));
    }

    let created = 0;
    const toInsert: Array<{ d: DiscoveredDevice; subnet: string }> = [];
    const toUpdate: Array<{ id: number; d: DiscoveredDevice; subnet: string }> = [];
    for (const d of devices) {
      const subnet = deriveSubnet(d.ip);
      const existingId = idByIp.get(d.ip);
      if (existingId !== undefined) toUpdate.push({ id: existingId, d, subnet });
      else {
        created++;
        toInsert.push({ d, subnet });
      }
    }

    // P3.8: refresh existing devices with ONE multi-row CASE-UPDATE per chunk
    // instead of one UPDATE per device (a /16 scan re-checks hundreds of known
    // IPs). Each column keeps its old per-row semantics: non-empty discovered
    // values win, empty ones leave the stored value untouched, and the
    // type_source/type_confidence provenance guards still apply.
    for (const chunk of chunkArr(toUpdate, 250)) {
      const sets: string[] = [];
      const params: unknown[] = [];
      // CASE id WHEN ? THEN <valueExpr> ... ELSE <col> END
      const addCaseCol = (col: string, valueExpr: string, valueParams: (e: { id: number; d: DiscoveredDevice; subnet: string }) => unknown[]): void => {
        sets.push(`${col} = CASE id ${chunk.map(() => `WHEN ? THEN ${valueExpr}`).join(' ')} ELSE ${col} END`);
        for (const e of chunk) params.push(e.id, ...valueParams(e));
      };
      addCaseCol('mac', `CASE WHEN ? = '' THEN mac ELSE ? END`, (e) => [e.d.mac, e.d.mac]);
      addCaseCol('hostname', `CASE WHEN ? = '' THEN hostname ELSE ? END`, (e) => [e.d.hostname, e.d.hostname]);
      addCaseCol('vendor', `CASE WHEN ? = '' THEN vendor ELSE ? END`, (e) => [e.d.vendor, e.d.vendor]);
      // Manual type lock: a device_type set from the Devices tab (type_source=
      // 'manual') must survive discovery scans — the provenance model in
      // update()/updateNode() promises classification can't revert it. Without
      // this guard a signal-less scan reclassified the device to 'unknown'.
      addCaseCol('device_type', `CASE WHEN type_source = 'manual' THEN device_type ELSE ? END`, (e) => [e.d.deviceType]);
      // An empty discovered OS keeps the stored value (same pattern as
      // mac/hostname/vendor): a scan without OS signals must not wipe a
      // manually set OS.
      addCaseCol('os', `CASE WHEN ? = '' THEN os ELSE ? END`, (e) => [e.d.os, e.d.os]);
      addCaseCol('status', '?', (e) => [e.d.status]);
      addCaseCol('model', `CASE WHEN ? = '' THEN model ELSE ? END`, (e) => [e.d.model ?? '', e.d.model ?? '']);
      // Manual provenance (and its confidence 1) is never overwritten by
      // discovery signals — it pairs with the device_type lock above.
      addCaseCol('type_source', `CASE WHEN ? = 'unknown' OR type_source = 'manual' THEN type_source ELSE ? END`, (e) => [e.d.typeSource ?? 'unknown', e.d.typeSource ?? 'unknown']);
      addCaseCol('type_confidence', `CASE WHEN ? = 0 OR type_source = 'manual' THEN type_confidence ELSE ? END`, (e) => [e.d.typeConfidence ?? 0, e.d.typeConfidence ?? 0]);
      addCaseCol('metadata', `CASE WHEN ? = '{}' THEN metadata ELSE ? END`, (e) => [JSON.stringify(e.d.metadata), JSON.stringify(e.d.metadata)]);
      addCaseCol('subnet', '?', (e) => [e.subnet]);
      sets.push('last_seen_at = ?');
      params.push(now);
      sets.push('updated_at = ?');
      params.push(now);
      await this.db.execute(
        `UPDATE devices SET ${sets.join(', ')} WHERE id IN (${chunk.map(() => '?').join(',')})`,
        [...params, ...chunk.map((e) => e.id)],
      );
    }

    // P3.1: one multi-row INSERT per chunk for every new device, then a single
    // event per device (events stay ordered by insertion, same as before).
    if (toInsert.length > 0) {
      const tuple = `(?, ?, ?, ?, ?, ?, ?, ?, 'discovered', 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
      const cols = `(name, ip, mac, hostname, vendor, device_type, os, status, source,
              is_managed, is_monitored, model, type_source, type_confidence,
              subnet, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by)`;
      for (const chunk of chunkArr(toInsert, 100)) {
        const params: unknown[] = [];
        for (const { d, subnet } of chunk) {
          params.push(
            d.hostname || d.ip,
            d.ip,
            d.mac,
            d.hostname,
            d.vendor,
            d.deviceType,
            d.os,
            d.status,
            d.model ?? '',
            d.typeSource ?? 'unknown',
            d.typeConfidence ?? 0,
            subnet,
            JSON.stringify(d.metadata),
            now,
            now,
            now,
            now,
            byUserId ?? null,
          );
        }
        await this.db.execute(
          `INSERT INTO devices ${cols} VALUES ${chunk.map(() => tuple).join(', ')}`,
          params,
        );
      }
      for (const { d } of toInsert) {
        await this.events.emit({
          type: 'device.discovered',
          severity: 'info',
          sourceType: 'device',
          sourceId: d.ip,
          message: `Обнаружено новое устройство ${d.ip}${d.hostname ? ` (${d.hostname})` : ''}`,
          data: { ip: d.ip, mac: d.mac, vendor: d.vendor },
        });
      }
    }
    return created;
  }

  /** Manually add a device. */
  async create(input: CreateDeviceInput, byUserId?: number): Promise<DeviceRecord> {
    const ip = input.ip.trim();
    const mac = input.mac ? normalizeMac(input.mac) ?? input.mac.toLowerCase() : '';
    const vendor = input.mac ? lookupVendor(mac) : '';
    const hostname = input.hostname ?? '';
    const classification = classifyDevice({ vendor, hostname });
    const deviceType = input.deviceType ?? classification.deviceType;
    const os = input.os ?? (classification.os || inferOs(vendor, hostname));
    const model = input.model ?? classification.model;
    const typeSource = input.deviceType ? 'manual' : classification.typeSource;
    const typeConfidence = input.deviceType ? 1 : classification.confidence;
    const subnet = input.subnet ?? deriveSubnet(ip);
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO devices
         (name, ip, mac, hostname, vendor, device_type, os, status, source,
          is_managed, is_monitored, model, type_source, type_confidence,
          subnet, notes, metadata, first_seen_at, last_seen_at, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        input.name ?? hostname ?? ip,
        ip,
        mac,
        hostname,
        vendor,
        deviceType,
        os,
        input.isManaged ? 1 : 0,
        input.isMonitored ? 1 : 0,
        model,
        typeSource,
        typeConfidence,
        subnet,
        input.notes ?? '',
        JSON.stringify({}),
        null,
        null,
        now,
        now,
        byUserId ?? null,
      ],
    );
    const id = Number(rows[0]?.id);
    const record = await this.get(id);
    await this.events.emit({
      type: 'device.added',
      severity: 'info',
      sourceType: 'device',
      sourceId: id,
      message: `Добавлено устройство ${record?.name ?? ip}`,
      data: { ip },
    });
    return record!;
  }

  async list(filters: {
    status?: DeviceStatus;
    deviceType?: DeviceType;
    search?: string;
    source?: 'discovered' | 'manual';
    limit?: number;
    offset?: number;
  } = {}): Promise<DeviceRecord[]> {
    const { whereSql, params } = buildListFilter(filters);
    const limit = Math.min(filters.limit ?? 200, 500);
    const offset = filters.offset ?? 0;
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT id, name, ip, mac, hostname, vendor, device_type, os, status, source,
              is_managed, is_monitored, model, type_source, type_confidence, subnet,
              notes, metadata, first_seen_at, last_seen_at, created_at, updated_at
       FROM devices ${whereSql} ORDER BY status DESC, ip ASC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    return rows.map(mapDevice);
  }

  /** Total number of devices matching the same filters (ignores pagination). */
  async count(filters: {
    status?: DeviceStatus;
    deviceType?: DeviceType;
    search?: string;
    source?: 'discovered' | 'manual';
  } = {}): Promise<number> {
    const { whereSql, params } = buildListFilter(filters);
    const row = await this.db.queryOne<{ total: number }>(
      `SELECT COUNT(*) AS total FROM devices ${whereSql}`,
      params,
    );
    return Number(row?.total ?? 0);
  }

  /**
   * Every device in the inventory, paged by immutable `id`.
   *
   * P3.10: the alert/automation evaluators previously used `list({limit:500})`
   * and silently ignored devices beyond the first 500 (ORDER BY status DESC,
   * ip ASC pushes 'unknown' devices to the tail, so whole groups were never
   * evaluated). Keyset pagination avoids OFFSET re-scans and is immune to the
   * status ordering of `list()`.
   */
  async listAll(): Promise<DeviceRecord[]> {
    const all: DeviceRecord[] = [];
    let afterId = 0;
    for (;;) {
      const rows = await this.db.query<Record<string, unknown>>(
        `SELECT id, name, ip, mac, hostname, vendor, device_type, os, status, source,
                is_managed, is_monitored, model, type_source, type_confidence, subnet,
                notes, metadata, first_seen_at, last_seen_at, created_at, updated_at
         FROM devices WHERE id > ? ORDER BY id ASC LIMIT 500`,
        [afterId],
      );
      const page = rows.map(mapDevice);
      if (page.length === 0) break;
      all.push(...page);
      afterId = page[page.length - 1]!.id;
    }
    return all;
  }

  async get(id: number): Promise<DeviceRecord | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT id, name, ip, mac, hostname, vendor, device_type, os, status, source,
              is_managed, is_monitored, model, type_source, type_confidence, subnet,
              notes, metadata, first_seen_at, last_seen_at, created_at, updated_at
       FROM devices WHERE id = ?`,
      [id],
    );
    return row ? mapDevice(row) : undefined;
  }

  async getByIp(ip: string): Promise<DeviceRecord | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT id, name, ip, mac, hostname, vendor, device_type, os, status, source, is_managed, is_monitored, model, type_source, type_confidence, subnet, notes, metadata, first_seen_at, last_seen_at, created_at, updated_at FROM devices WHERE ip = ?',
      [ip],
    );
    return row ? mapDevice(row) : undefined;
  }

  async update(id: number, input: DeviceUpdateInput, byUserId?: number): Promise<DeviceRecord | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (input.name !== undefined) { sets.push('name = ?'); params.push(input.name); }
    if (input.ip !== undefined) {
      const newIp = input.ip.trim();
      sets.push('ip = ?'); params.push(newIp);
      // Re-derive the subnet when the address changes (P1-2).
      if (input.subnet === undefined) { sets.push('subnet = ?'); params.push(deriveSubnet(newIp)); }
    }
    if (input.mac !== undefined) {
      const mac = normalizeMac(input.mac) ?? input.mac.toLowerCase();
      sets.push('mac = ?'); params.push(mac);
      sets.push('vendor = ?'); params.push(lookupVendor(mac));
    }
    if (input.hostname !== undefined) { sets.push('hostname = ?'); params.push(input.hostname); }
    if (input.deviceType !== undefined) {
      sets.push('device_type = ?'); params.push(input.deviceType);
      // Manual override: lock the type so classification/discovery can't
      // revert it to 'unknown' later (provenance model).
      sets.push('type_source = ?'); params.push('manual');
      sets.push('type_confidence = ?'); params.push(1);
    }
    if (input.os !== undefined) { sets.push('os = ?'); params.push(input.os); }
    if (input.vendor !== undefined) { sets.push('vendor = ?'); params.push(input.vendor); }
    if (input.model !== undefined) { sets.push('model = ?'); params.push(input.model); }
    if (input.subnet !== undefined) { sets.push('subnet = ?'); params.push(input.subnet); }
    if (input.notes !== undefined) { sets.push('notes = ?'); params.push(input.notes); }
    if (input.isManaged !== undefined) { sets.push('is_managed = ?'); params.push(input.isManaged ? 1 : 0); }
    if (input.isMonitored !== undefined) { sets.push('is_monitored = ?'); params.push(input.isMonitored ? 1 : 0); }
    if (sets.length === 0) return this.get(id);
    const now = nowIso();
    sets.push('updated_at = ?');
    params.push(now);
    params.push(id);
    await this.db.transaction(async (tx) => {
      await tx.execute(`UPDATE devices SET ${sets.join(', ')} WHERE id = ?`, params);
      // An explicit type change from the Devices tab must be reflected on the
      // topology node right away. The node switches to type_source='auto' so it
      // keeps following the device on later syncs (the device is the authority
      // after a direct Devices-tab edit).
      if (input.deviceType !== undefined) {
        await tx.execute(
          `UPDATE topology_nodes SET node_type = ?, type_source = 'auto', updated_at = ? WHERE device_id = ?`,
          [input.deviceType, now, id],
        );
      }
    });
    const updated = await this.get(id);
    await this.events.emit({
      type: 'device.updated',
      severity: 'info',
      sourceType: 'device',
      sourceId: id,
      message: `Устройство ${updated?.name ?? id} обновлено`,
      data: { ip: updated?.ip },
    });
    return updated;
  }

  async remove(id: number): Promise<boolean> {
    const result = await this.db.execute('DELETE FROM devices WHERE id = ?', [id]);
    return result.changes > 0;
  }

  /** Re-probe a single device (ping + DNS). */
  async refreshDevice(id: number): Promise<DeviceRecord | undefined> {
    const device = await this.get(id);
    if (!device) return undefined;
    const probe = new PingProbe(this.executor);
    const result = await probe.probe(device.ip, 1000);
    const now = nowIso();
    if (result.reachable) this.lastProbeOk.set(device.id, Date.now());
    const status: DeviceStatus = result.reachable ? 'online' : device.status;
    const hostname = result.reachable ? (await reverseLookup(device.ip) || device.hostname) : device.hostname;
    await this.db.execute(
      'UPDATE devices SET status = ?, hostname = ?, last_seen_at = ?, updated_at = ? WHERE id = ?',
      [status, hostname, result.reachable ? now : device.lastSeenAt, now, id],
    );
    await this.recordStatus(device, status);
    return this.get(id);
  }

  /** Record a status sample for the history chart. */
  async recordStatus(device: DeviceRecord | { id: number; ip: string }, status: DeviceStatus, latencyMs: number | null = null): Promise<void> {
    await this.db.execute(
      'INSERT INTO device_history (device_id, status, latency_ms, collected_at) VALUES (?, ?, ?, ?)',
      [device.id, status, latencyMs, nowIso()],
    );
  }

  /**
   * Watchdog: probes known device IPs periodically and emits
   * device.online / device.offline transition events. Returns how many
   * devices were scanned and how many changed status (P2.10).
   *
   * P2.11: pages through ALL devices — a single 500-device page previously
   * skipped devices #501+ forever. Each page is swept with bounded concurrency.
   *
   * Keyset pagination by the immutable `id` column is required here: the loop
   * itself mutates `status`, which is part of the ORDER BY of `list()` — with
   * OFFSET pages, already-flipped rows shift between pages and devices can be
   * skipped entirely. `WHERE id > ? ORDER BY id` is immune to that.
   */
  async runWatchdog(): Promise<{ scanned: number; changed: number }> {
    const probe = new PingProbe(this.executor);
    let scanned = 0;
    let changed = 0;
    let afterId = 0;
    const seenIds = new Set<number>();
    for (;;) {
      const rows = await this.db.query<Record<string, unknown>>(
        `SELECT id, name, ip, mac, hostname, vendor, device_type, os, status, source,
                is_managed, is_monitored, model, type_source, type_confidence, subnet,
                notes, metadata, first_seen_at, last_seen_at, created_at, updated_at
         FROM devices WHERE id > ? ORDER BY id ASC LIMIT ?`,
        [afterId, 500],
      );
      const devices = rows.map(mapDevice);
      if (devices.length === 0) break;
      const ips = devices.filter((d) => d.ip).map((d) => d.ip);
      const results = await probe.sweep(ips, { timeoutMs: 1000, concurrency: 30 });
      const now = Date.now();
      for (const device of devices) {
        seenIds.add(device.id);
        const r = results.get(device.ip);
        const isOnline = Boolean(r?.reachable);
        // Grace clock: refreshed on every successful probe; seeded from the
        // persisted last_seen_at on the first failure after a restart, so a
        // device that was already down is still marked offline promptly.
        if (isOnline) {
          this.lastProbeOk.set(device.id, now);
        } else if (!this.lastProbeOk.has(device.id)) {
          this.lastProbeOk.set(device.id, Date.parse(device.lastSeenAt ?? '0') || 0);
        }
        const lastOk = this.lastProbeOk.get(device.id) ?? 0;
        const next: DeviceStatus = isOnline
          ? 'online'
          : now - lastOk > OFFLINE_AFTER_MS
            ? 'offline'
            : device.status;
        if (device.status !== next) {
          changed++;
          await this.db.execute(
            'UPDATE devices SET status = ?, last_seen_at = ?, updated_at = ? WHERE id = ?',
            [next, isOnline ? nowIso() : device.lastSeenAt, nowIso(), device.id],
          );
          await this.events.emit({
            type: isOnline ? 'device.online' : 'device.offline',
            severity: isOnline ? 'info' : 'warning',
            sourceType: 'device',
            sourceId: device.id,
            message: `${device.name || device.ip} ${isOnline ? 'в сети' : 'не отвечает'}`,
            data: { ip: device.ip, latencyMs: r?.latencyMs ?? null },
          });
          await this.recordStatus({ id: device.id, ip: device.ip }, next, r?.latencyMs ?? null);
          logger.info({ device: device.name, next }, 'device status change');
        }
      }
      scanned += devices.length;
      const last = devices[devices.length - 1];
      if (last) afterId = last.id;
      if (devices.length < 500) break;
    }
    // Forget devices that left the inventory (deleted or IP changed).
    for (const id of this.lastProbeOk.keys()) {
      if (!seenIds.has(id)) this.lastProbeOk.delete(id);
    }
    return { scanned, changed };
  }
}

/** Escape LIKE wildcards so user input matches literally (P1.8). */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Build the shared WHERE clause + params for device list filters. */
function buildListFilter(filters: {
  status?: DeviceStatus;
  deviceType?: DeviceType;
  search?: string;
  source?: 'discovered' | 'manual';
}): { whereSql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.status) {
    where.push('status = ?');
    params.push(filters.status);
  }
  if (filters.deviceType) {
    where.push('device_type = ?');
    params.push(filters.deviceType);
  }
  if (filters.source) {
    where.push('source = ?');
    params.push(filters.source);
  }
  if (filters.search) {
    const like = `%${escapeLike(filters.search)}%`;
    where.push(
      "(name LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\' OR hostname LIKE ? ESCAPE '\\' OR mac LIKE ? ESCAPE '\\' OR vendor LIKE ? ESCAPE '\\')",
    );
    params.push(like, like, like, like, like);
  }
  return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

function mapDevice(row: Record<string, unknown>): DeviceRecord {
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    ip: String(row.ip ?? ''),
    mac: String(row.mac ?? ''),
    hostname: String(row.hostname ?? ''),
    vendor: String(row.vendor ?? ''),
    deviceType: (row.device_type as DeviceType) ?? 'unknown',
    os: String(row.os ?? ''),
    status: (row.status as DeviceStatus) ?? 'unknown',
    source: (row.source as 'discovered' | 'manual') ?? 'discovered',
    notes: String(row.notes ?? ''),
    isManaged: Boolean(row.is_managed),
    isMonitored: Boolean(row.is_monitored),
    model: String(row.model ?? ''),
    typeSource: String(row.type_source ?? 'unknown'),
    typeConfidence: Number(row.type_confidence ?? 0),
    subnet: String(row.subnet ?? ''),
    metadata: safeJson(String(row.metadata ?? '')),
    firstSeenAt: row.first_seen_at ? String(row.first_seen_at) : null,
    lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function safeJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

