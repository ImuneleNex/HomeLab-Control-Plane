import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import type { EventsService } from '../events/events.service.js';
import { MetricsService } from '../monitoring/metrics.service.js';
import { DevicesService, type DeviceRecord } from '../devices/devices.service.js';
import { StorageService } from '../storage/storage.service.js';
import { encryptSecret, decryptSecret } from '../../security/encryption.js';
import { assertSafeUrlShape, safeFetch, type SafeFetchInit } from '../../security/ssrf.js';
import { logger } from '../../logger.js';

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertStatus = 'open' | 'acknowledged' | 'resolved';

export interface AlertRule {
  id: number;
  name: string;
  description: string;
  severity: AlertSeverity;
  condition: Record<string, unknown>;
  enabled: boolean;
  cooldownSeconds: number;
  throttleSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface AlertRecord {
  id: number;
  ruleId: number | null;
  sourceType: string;
  /**
   * Polymorphic source id: numeric for device/managed_host/automation
   * sources, a string for docker container ids (hex — never numeric).
   */
  sourceId: number | string | null;
  message: string;
  severity: AlertSeverity;
  status: AlertStatus;
  firstOccurredAt: string;
  lastOccurredAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: number | null;
  resolvedAt: string | null;
  occurrenceCount: number;
  data: Record<string, unknown>;
}

export interface NotificationChannelRecord {
  id: number;
  name: string;
  type: 'telegram' | 'webhook';
  config: Record<string, unknown>;
  enabled: boolean;
}

export type ChannelType = 'telegram' | 'webhook';

export interface ChannelInput {
  name: string;
  type: ChannelType;
  config: Record<string, unknown>;
  enabled?: boolean;
}

/** P2.19: a readable notification-delivery record (was written, never read). */
export interface NotificationDelivery {
  id: number;
  alertId: number;
  channelId: number;
  channelName: string;
  channelType: string;
  status: 'sent' | 'failed';
  error: string;
  sentAt: string | null;
  alertMessage: string;
}

type ConditionResult = Array<{
  sourceType: string;
  sourceId: number | string | null;
  message: string;
  data: Record<string, unknown>;
}>;

/**
 * Minimal Docker client surface used by docker alert rules (P2: the real
 * dockerode `Docker` satisfies it structurally). Injectable for tests.
 */
export interface DockerClientLike {
  listContainers(options: { all: boolean }): Promise<Array<Record<string, unknown>>>;
}

export interface DockerClientsLike {
  clientFor(hostId: number): Promise<DockerClientLike>;
}

/**
 * Alerting: rules, alert lifecycle, notification channels and the
 * periodic condition evaluator.
 */
export class AlertsService {
  private sustained = new Map<string, number>(); // conditionKey -> startedAt ms

  constructor(
    private db: Db,
    private events: EventsService,
    private metrics: MetricsService,
    private devices: DevicesService,
    private storage: StorageService,
    /**
     * Optional Docker client factory (test seam — same pattern as the
     * scanner's injectable SnmpProbe). Defaults to the real DockerHostService.
     */
    private dockerClients: DockerClientsLike | null = null,
  ) {}

  // ---------- Rules ----------

  async listRules(): Promise<AlertRule[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT id, name, description, severity, condition, enabled, cooldown_seconds, throttle_seconds, created_at, updated_at FROM alert_rules ORDER BY id',
    );
    return rows.map(mapRule);
  }

  async createRule(input: {
    name: string;
    description?: string;
    severity: AlertSeverity;
    condition: Record<string, unknown>;
    enabled?: boolean;
    cooldownSeconds?: number;
    throttleSeconds?: number;
  }): Promise<AlertRule> {
    validateCondition(input.condition);
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO alert_rules (name, description, severity, condition, enabled, cooldown_seconds, throttle_seconds, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        input.name,
        input.description ?? '',
        input.severity,
        JSON.stringify(input.condition),
        input.enabled === false ? 0 : 1,
        input.cooldownSeconds ?? 300,
        input.throttleSeconds ?? 60,
        now,
        now,
      ],
    );
    return (await this.getRule(Number(rows[0]?.id)))!;
  }

  async updateRule(id: number, patch: Partial<Parameters<AlertsService['createRule']>[0]>): Promise<AlertRule | undefined> {
    if (patch.condition) validateCondition(patch.condition);
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries({
      name: patch.name,
      description: patch.description,
      severity: patch.severity,
      condition: patch.condition ? JSON.stringify(patch.condition) : undefined,
      enabled: patch.enabled === undefined ? undefined : patch.enabled ? 1 : 0,
      cooldownSeconds: patch.cooldownSeconds,
      throttleSeconds: patch.throttleSeconds,
    })) {
      if (value !== undefined) {
        sets.push(`${snake(key)} = ?`);
        params.push(value);
      }
    }
    if (sets.length === 0) return this.getRule(id);
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);
    await this.db.execute(`UPDATE alert_rules SET ${sets.join(', ')} WHERE id = ?`, params);
    return this.getRule(id);
  }

  async deleteRule(id: number): Promise<boolean> {
    const result = await this.db.execute('DELETE FROM alert_rules WHERE id = ?', [id]);
    if (result.changes > 0) {
      await this.db.execute('UPDATE alerts SET rule_id = NULL WHERE rule_id = ?', [id]);
      this.clearSustainedForRule(id);
    }
    return result.changes > 0;
  }

  /** Drop sustained-condition state once a rule is gone (bounds the map). */
  private clearSustainedForRule(ruleId: number): void {
    const prefixes = [`metric:${ruleId}:`, `device:${ruleId}:`, `storage:${ruleId}:`, `docker:${ruleId}:`];
    for (const key of this.sustained.keys()) {
      if (prefixes.some((p) => key.startsWith(p))) this.sustained.delete(key);
    }
  }

  async getRule(id: number): Promise<AlertRule | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT id, name, description, severity, condition, enabled, cooldown_seconds, throttle_seconds, created_at, updated_at FROM alert_rules WHERE id = ?',
      [id],
    );
    return row ? mapRule(row) : undefined;
  }

  // ---------- Channels ----------

  async listChannels(): Promise<NotificationChannelRecord[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT id, name, type, config, enabled FROM notification_channels ORDER BY name',
    );
    return rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      type: (r.type as ChannelType) ?? 'telegram',
      config: decryptConfig(String(r.config ?? '')),
      enabled: Boolean(r.enabled),
    }));
  }

  async createChannel(input: ChannelInput): Promise<NotificationChannelRecord> {
    validateChannel(input);
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO notification_channels (name, type, config, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        input.name,
        input.type,
        encryptSecret(JSON.stringify(input.config)),
        input.enabled === false ? 0 : 1,
        now,
        now,
      ],
    );
    const id = Number(rows[0]?.id);
    return { id, name: input.name, type: input.type, config: input.config, enabled: input.enabled !== false };
  }

  async updateChannel(id: number, patch: Partial<ChannelInput>): Promise<NotificationChannelRecord | undefined> {
    const existing = await this.getChannel(id);
    if (!existing) return undefined;
    const merged = { ...existing, ...patch, config: patch.config ?? existing.config };
    validateChannel(merged);
    await this.db.execute(
      'UPDATE notification_channels SET name = ?, type = ?, config = ?, enabled = ?, updated_at = ? WHERE id = ?',
      [merged.name, merged.type, encryptSecret(JSON.stringify(merged.config)), merged.enabled === false ? 0 : 1, nowIso(), id],
    );
    return (await this.getChannel(id))!;
  }

  async deleteChannel(id: number): Promise<boolean> {
    const result = await this.db.execute('DELETE FROM notification_channels WHERE id = ?', [id]);
    return result.changes > 0;
  }

  async getChannel(id: number): Promise<NotificationChannelRecord | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT id, name, type, config, enabled FROM notification_channels WHERE id = ?',
      [id],
    );
    if (!row) return undefined;
    return {
      id: Number(row.id),
      name: String(row.name),
      type: (row.type as ChannelType) ?? 'telegram',
      config: decryptConfig(String(row.config ?? '')),
      enabled: Boolean(row.enabled),
    };
  }

  /** Send a test message through a channel. */
  async testChannel(id: number): Promise<{ ok: boolean; error?: string }> {
    const channel = await this.getChannel(id);
    if (!channel) return { ok: false, error: 'channel not found' };
    try {
      await this.sendToChannel(channel, {
        title: 'Тест канала уведомлений',
        severity: 'info',
        message: 'HomeLab Control Plane — проверка канала.',
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  // ---------- Alerts ----------

  async listAlerts(filters: { status?: AlertStatus; severity?: AlertSeverity; limit?: number } = {}): Promise<AlertRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filters.status) { where.push('status = ?'); params.push(filters.status); }
    if (filters.severity) { where.push('severity = ?'); params.push(filters.severity); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(filters.limit ?? 100, 500);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT id, rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, acknowledged_at, acknowledged_by, resolved_at, occurrence_count, data
       FROM alerts ${whereSql} ORDER BY id DESC LIMIT ?`,
      [...params, limit],
    );
    return rows.map(mapAlert);
  }

  async getAlert(id: number): Promise<AlertRecord | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT id, rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, acknowledged_at, acknowledged_by, resolved_at, occurrence_count, data
       FROM alerts WHERE id = ?`,
      [id],
    );
    return row ? mapAlert(row) : undefined;
  }

  async acknowledgeAlert(id: number, byUserId?: number): Promise<AlertRecord | undefined> {
    const alert = await this.getAlert(id);
    if (!alert) return undefined;
    if (alert.status !== 'open') return alert;
    // P2.5: record who acknowledged the alert (byUserId was previously ignored).
    const now = nowIso();
    await this.db.execute(
      'UPDATE alerts SET status = ?, acknowledged_at = ?, acknowledged_by = ?, updated_at = ? WHERE id = ?',
      ['acknowledged', now, byUserId ?? null, now, id],
    );
    return this.getAlert(id);
  }

  async resolveAlert(id: number): Promise<AlertRecord | undefined> {
    const alert = await this.getAlert(id);
    if (!alert) return undefined;
    if (alert.status === 'resolved') return alert;
    await this.db.execute('UPDATE alerts SET status = ?, resolved_at = ?, updated_at = ? WHERE id = ?', [
      'resolved',
      nowIso(),
      nowIso(),
      id,
    ]);
    await this.events.emit({
      type: 'alert.resolved',
      severity: 'info',
      sourceType: 'alert',
      sourceId: id,
      message: `Алерт закрыт: ${alert.message}`,
    });
    return this.getAlert(id);
  }

  // ---------- Evaluator ----------

  /** Evaluate all enabled rules against live data. Returns created alerts. */
  async evaluateAll(): Promise<AlertRecord[]> {
    const rules = (await this.listRules()).filter((r) => r.enabled);
    const created: AlertRecord[] = [];
    // P3.12: load the device inventory ONCE per 15 s pass — with N device
    // rules, the old code ran listAll() (2+ SELECTs) per rule, i.e. N× more
    // reads of the same table. The snapshot is shared by every rule in this
    // pass; mutations invalidate nothing here because evaluateAll runs on the
    // same cadence as the watchdog and always re-reads the next pass.
    const needsDevices = rules.some(
      (r) => (r.condition as Record<string, unknown> | undefined)?.type === 'device',
    );
    const devices = needsDevices ? await this.devices.listAll() : undefined;
    for (const rule of rules) {
      try {
        const results = await this.evaluateRule(rule, devices);
        if (results.length === 0) continue;
        // P3.9: fetch the rule's existing open and resolved alerts with ONE
        // bulk SELECT each, instead of 2 SELECTs per condition result — during
        // an alert storm (e.g. an outage flips 300 devices) this replaces
        // 2×N queries per 15 s pass with 2 queries.
        const openByKey = await this.loadAlertsByKey(rule.id, "status IN ('open', 'acknowledged')");
        const resolvedByKey = await this.loadAlertsByKey(rule.id, "status = 'resolved'");
        for (const res of results) {
          const alert = await this.upsertAlert(rule, res, openByKey, resolvedByKey);
          if (alert) created.push(alert);
        }
      } catch (err) {
        logger.error({ rule: rule.id, err: (err as Error).message }, 'rule evaluation failed');
      }
    }
    return created;
  }

  /**
   * Latest alert per (source_type, source_id) matching `statusPred`.
   * P3.9: replaces the per-result existence/cooldown SELECTs in upsertAlert.
   */
  private async loadAlertsByKey(
    ruleId: number,
    statusPred: string,
  ): Promise<Map<string, { id: number; last_occurred_at: string }>> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT source_type, source_id, id, last_occurred_at
       FROM alerts WHERE rule_id = ? AND ${statusPred}`,
      [ruleId],
    );
    const byKey = new Map<string, { id: number; last_occurred_at: string }>();
    for (const r of rows) {
      const key = `${String(r.source_type)}:${r.source_id === null ? 'null' : String(r.source_id)}`;
      const existing = byKey.get(key);
      if (!existing || Number(r.id) > existing.id) {
        byKey.set(key, { id: Number(r.id), last_occurred_at: String(r.last_occurred_at ?? '') });
      }
    }
    return byKey;
  }

  async evaluateRule(rule: AlertRule, devices?: DeviceRecord[]): Promise<ConditionResult> {
    const cond = rule.condition as Record<string, any>;
    const type = cond.type as string;
    if (type === 'metric') return this.evalMetricRule(rule, cond);
    if (type === 'device') return this.evalDeviceRule(rule, cond, devices);
    if (type === 'storage') return this.evalStorageRule(rule, cond);
    if (type === 'docker') return this.evalDockerRule(rule, cond);
    return [];
  }

  private async evalMetricRule(rule: AlertRule, cond: Record<string, any>): Promise<ConditionResult> {
    const results: ConditionResult = [];
    const hostId = Number(cond.hostId);
    if (!hostId) return results;
    const latest = await this.metrics.latest(hostId, [cond.metric]);
    const sample = latest.find((m) => m.name === cond.metric && labelsMatch(m.labels, cond.labels));
    if (!sample) return results;
    const value = sample.value;
    const ok = compare(value, cond.op ?? '>', Number(cond.threshold));
    const key = `metric:${rule.id}:${hostId}:${cond.metric}:${JSON.stringify(cond.labels ?? {})}`;
    if (ok && this.sustainedFor(key, cond.forSeconds ?? 0)) {
      results.push({
        sourceType: 'managed_host',
        sourceId: hostId,
        message: `${rule.name}: ${cond.metric} = ${value.toFixed(2)} (порог ${cond.threshold})`,
        data: { metric: cond.metric, value, threshold: cond.threshold, hostId, labels: cond.labels },
      });
      this.sustained.delete(key);
    } else if (!ok) {
      this.sustained.delete(key);
    }
    return results;
  }

  private async evalDeviceRule(
    rule: AlertRule,
    cond: Record<string, any>,
    devices?: DeviceRecord[],
  ): Promise<ConditionResult> {
    const results: ConditionResult = [];
    // P3.10: page through ALL devices — the old `list({limit:500})` silently
    // skipped devices beyond the first 500 (status-ordered), so device rules
    // never saw part of the inventory. P3.12: evaluateAll passes the shared
    // per-pass snapshot; standalone calls fall back to a fresh listAll().
    const all = devices ?? (await this.devices.listAll());
    const target = cond.deviceId ? all.filter((d) => d.id === Number(cond.deviceId)) : all;
    const want = String(cond.state ?? 'offline'); // 'online' | 'offline'
    for (const device of target) {
      const matches = device.status === want;
      const key = `device:${rule.id}:${device.id}:${want}`;
      if (matches && this.sustainedFor(key, cond.forSeconds ?? 0)) {
        results.push({
          sourceType: 'device',
          sourceId: device.id,
          message: `${rule.name}: ${device.name || device.ip} — статус ${want}`,
          data: { ip: device.ip, status: device.status },
        });
        this.sustained.delete(key);
      } else if (!matches) {
        this.sustained.delete(key);
      }
    }
    return results;
  }

  private async evalStorageRule(rule: AlertRule, cond: Record<string, any>): Promise<ConditionResult> {
    const results: ConditionResult = [];
    const hostId = Number(cond.hostId);
    const mount = String(cond.mount ?? '');
    const metric = String(cond.metric ?? 'disk.usage_percent');
    const hosts = hostId ? [hostId] : (await this.db.query<{ id: number }>('SELECT id FROM managed_hosts')).map((h) => Number(h.id));
    // P3.6: fetch every target host's filesystems in ONE batched query instead
    // of one SELECT per host (the evaluator runs every 15s).
    const byHost = await this.storage.filesystemsForHosts(hosts);
    for (const hid of hosts) {
      const fss = byHost.get(hid) ?? [];
      for (const fs of fss) {
        if (mount && fs.mountPoint !== mount) continue;
        const value =
          metric === 'disk.usage_percent'
            ? fs.totalBytes > 0 ? (fs.usedBytes / fs.totalBytes) * 100 : 0
            : metric === 'free_bytes'
              ? fs.freeBytes
              : metric === 'used_bytes'
                ? fs.usedBytes
                : fs.totalBytes > 0 ? (fs.freeBytes / fs.totalBytes) * 100 : 0;
        const ok = compare(value, cond.op ?? '>', Number(cond.threshold));
        const key = `storage:${rule.id}:${hid}:${fs.mountPoint}`;
        if (ok && this.sustainedFor(key, cond.forSeconds ?? 0)) {
          results.push({
            sourceType: 'managed_host',
            sourceId: hid,
            message: `${rule.name}: ${fs.mountPoint} (${metric} = ${value.toFixed(1)}, порог ${cond.threshold})`,
            data: { mount: fs.mountPoint, metric, value, threshold: cond.threshold, hostId: hid },
          });
          this.sustained.delete(key);
        } else if (!ok) {
          this.sustained.delete(key);
        }
      }
    }
    return results;
  }

  private async evalDockerRule(rule: AlertRule, cond: Record<string, any>): Promise<ConditionResult> {
    // Docker state checks hit the live API; failures are skipped silently.
    const results: ConditionResult = [];
    const hostId = Number(cond.hostId);
    if (!hostId) return results;
    let docker: DockerClientLike;
    try {
      if (this.dockerClients) {
        docker = await this.dockerClients.clientFor(hostId);
      } else {
        const { DockerHostService } = await import('../docker/docker.service.js');
        docker = (await new DockerHostService(this.db, this.events).clientFor(hostId)) as unknown as DockerClientLike;
      }
      const containers = await docker.listContainers({ all: true });
      const namePattern = cond.namePattern ? new RegExp(String(cond.namePattern)) : null;
      const want = String(cond.state ?? 'exited');
      for (const c of containers) {
        const name = String((c.Names as string[])?.[0] ?? '').replace(/^\//, '');
        if (namePattern && !namePattern.test(name)) continue;
        const matches = String(c.State ?? '') === want;
        const key = `docker:${rule.id}:${hostId}:${c.Id}`;
        if (matches && this.sustainedFor(key, cond.forSeconds ?? 0)) {
          results.push({
            sourceType: 'docker_container',
            sourceId: String(c.Id),
            message: `${rule.name}: контейнер ${name} — ${want}`,
            data: { container: name, state: c.State, hostId },
          });
          this.sustained.delete(key);
        } else if (!matches) {
          this.sustained.delete(key);
        }
      }
    } catch (err) {
      logger.debug({ rule: rule.id, err: (err as Error).message }, 'docker rule evaluation skipped');
    }
    return results;
  }

  /** Sustained-condition helper: returns true once the condition held for N seconds. */
  private sustainedFor(key: string, forSeconds: number): boolean {
    const now = Date.now();
    const start = this.sustained.get(key);
    if (start === undefined) {
      this.sustained.set(key, now);
      return false;
    }
    return forSeconds <= 0 || now - start >= forSeconds * 1000;
  }

  private async upsertAlert(
    rule: AlertRule,
    res: ConditionResult[number],
    openByKey: Map<string, { id: number; last_occurred_at: string }>,
    resolvedByKey: Map<string, { id: number; last_occurred_at: string }>,
  ): Promise<AlertRecord | undefined> {
    // source_id is polymorphic (TEXT since migration 008): numeric ids for
    // device/host sources, hex strings for docker containers. Never coerce
    // with Number() — a hex container id would become NaN and silently break
    // per-container dedupe (duplicate alerts + notifications every cycle).
    const sourceId = res.sourceId === null ? null : String(res.sourceId);
    const now = nowIso();
    // P3.9: existence and cooldown come from the per-rule bulk maps instead of
    // one SELECT per result; the key matches loadAlertsByKey's `type:value`.
    const key = `${res.sourceType}:${sourceId === null ? 'null' : sourceId}`;
    const existing = openByKey.get(key);
    if (existing) {
      // P2.5: throttle last_occurred_at updates — repeated evaluations within
      // throttleSeconds of the last recorded occurrence must not bump it
      // (only cooldownSeconds was honoured before).
      const throttleMs = rule.throttleSeconds * 1000;
      if (throttleMs > 0 && Date.now() - Date.parse(existing.last_occurred_at) < throttleMs) {
        return undefined;
      }
      await this.db.execute(
        'UPDATE alerts SET last_occurred_at = ?, occurrence_count = occurrence_count + 1 WHERE id = ?',
        [now, existing.id],
      );
      return undefined;
    }
    // Cooldown: avoid re-creating after resolution too quickly
    const cooldownFrom = resolvedByKey.get(key);
    if (cooldownFrom && Date.now() - Date.parse(cooldownFrom.last_occurred_at) < rule.cooldownSeconds * 1000) {
      return undefined;
    }
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO alerts (rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?) RETURNING id`,
      [rule.id, res.sourceType, sourceId, res.message, rule.severity, now, now, JSON.stringify(res.data), now, now],
    );
    const id = Number(rows[0]?.id);
    await this.events.emit({
      type: 'alert.created',
      severity: rule.severity,
      sourceType: 'alert',
      sourceId: id,
      message: res.message,
      data: res.data,
    });
    await this.notifyChannels({ id, message: res.message, severity: rule.severity, data: res.data });
    return this.getAlert(id);
  }

  // ---------- Notifications ----------

  /** P2.19: one delivery attempt record (written by notifyChannels). */
  async listNotifications(limit = 50, offset = 0): Promise<NotificationDelivery[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT n.id, n.alert_id, n.channel_id, c.name AS channel_name, c.type AS channel_type,
              n.status, n.error, n.sent_at, a.message AS alert_message
       FROM notifications n
       JOIN notification_channels c ON c.id = n.channel_id
       LEFT JOIN alerts a ON a.id = n.alert_id
       ORDER BY n.id DESC LIMIT ? OFFSET ?`,
      [limit, offset],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      alertId: Number(r.alert_id),
      channelId: Number(r.channel_id),
      channelName: String(r.channel_name),
      channelType: String(r.channel_type),
      status: String(r.status) as 'sent' | 'failed',
      error: String(r.error ?? ''),
      sentAt: r.sent_at ? String(r.sent_at) : null,
      alertMessage: r.alert_message ? String(r.alert_message) : '',
    }));
  }

  async notifyChannels(alert: { id: number; message: string; severity: AlertSeverity; data?: Record<string, unknown> }): Promise<void> {
    const channels = (await this.listChannels()).filter((c) => c.enabled);
    // Deliver in parallel so one slow/hanging channel does not delay the rest
    // (each send is individually bounded by notifyFetch's 5 s timeout).
    await Promise.all(
      channels.map(async (channel) => {
        try {
          await this.sendToChannel(channel, {
            title: `Алерт #${alert.id}`,
            severity: alert.severity,
            message: alert.message,
            data: alert.data,
          });
          await this.db.execute('INSERT INTO notifications (alert_id, channel_id, status, sent_at) VALUES (?, ?, ?, ?)', [
            alert.id,
            channel.id,
            'sent',
            nowIso(),
          ]);
        } catch (err) {
          await this.db.execute('INSERT INTO notifications (alert_id, channel_id, status, error) VALUES (?, ?, ?, ?)', [
            alert.id,
            channel.id,
            'failed',
            (err as Error).message.slice(0, 500),
          ]);
          logger.warn({ channel: channel.name, err: (err as Error).message }, 'notification failed');
        }
      }),
    );
  }

  async sendToChannel(channel: NotificationChannelRecord, payload: { title: string; severity: AlertSeverity; message: string; data?: unknown }): Promise<void> {
    if (channel.type === 'telegram') {
      const token = String(channel.config['botToken'] ?? '');
      const chatId = String(channel.config['chatId'] ?? '');
      if (!token || !chatId) throw new Error('telegram channel missing botToken/chatId');
      const text = `⚠️ *${payload.title}*\n${payload.message}`;
      // Build the URL safely: encoding the token prevents an `@`/`/` in the
      // stored secret from changing the host (SSRF via botToken).
      const telegramUrl = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
      // P2.16: an unresponsive Telegram API must not hang the alert pipeline.
      const res = await notifyFetch(telegramUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' }),
      });
      if (!res.ok) throw new Error(`telegram API HTTP ${res.status}`);
      return;
    }
    if (channel.type === 'webhook') {
      const url = String(channel.config['url'] ?? '');
      // P2.16: same hard timeout for webhooks — a dead receiver is recorded as
      // 'failed' instead of blocking alert evaluation forever. safeFetch
      // re-validates the URL, pins DNS and rejects redirects.
      const res = await notifyFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: payload.title, severity: payload.severity, message: payload.message, data: payload.data }),
      });
      if (!res.ok) throw new Error(`webhook returned HTTP ${res.status}`);
      return;
    }
    throw new Error(`unsupported channel type: ${channel.type}`);
  }
}

/** P2.16: fetch with a bounded timeout so stuck notification targets fail fast. */
const NOTIFY_TIMEOUT_MS = 5000;

async function notifyFetch(url: string, init: SafeFetchInit): Promise<Response> {
  return safeFetch(url, { ...init, signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS) });
}

// ---------- helpers ----------

export function validateCondition(cond: Record<string, unknown>): void {
  const type = String(cond.type ?? '');
  if (!['metric', 'device', 'storage', 'docker'].includes(type)) {
    throw Object.assign(new Error('condition.type must be metric|device|storage|docker'), { statusCode: 400 });
  }
  if (type === 'metric' || type === 'docker') {
    const hostId = Number(cond.hostId);
    if (!hostId) throw Object.assign(new Error('condition.hostId is required'), { statusCode: 400 });
  }
  if (type === 'metric' && typeof cond.metric !== 'string') {
    throw Object.assign(new Error('condition.metric is required'), { statusCode: 400 });
  }
  if ((type === 'metric' || type === 'storage') && cond.threshold === undefined) {
    throw Object.assign(new Error('condition.threshold is required'), { statusCode: 400 });
  }
  if (!['>', '<', '>=', '<=', '==', '!=', 'gt', 'lt', 'gte', 'lte', 'eq', 'neq'].includes(String(cond.op ?? '>'))) {
    throw Object.assign(new Error('invalid condition.op'), { statusCode: 400 });
  }
}

function validateChannel(channel: ChannelInput): void {
  if (!channel.name?.trim()) throw Object.assign(new Error('channel name required'), { statusCode: 400 });
  if (channel.type === 'telegram' && (!channel.config['botToken'] || !channel.config['chatId'])) {
    throw Object.assign(new Error('telegram channel requires botToken and chatId'), { statusCode: 400 });
  }
  if (channel.type === 'webhook') {
    const url = String(channel.config['url'] ?? '');
    const check = assertSafeUrlShape(url);
    if (!check.ok) throw Object.assign(new Error(`invalid webhook url: ${check.reason}`), { statusCode: 400 });
  }
}

function compare(value: number, op: string, threshold: number): boolean {
  // Accept both symbolic ('>') and word ('gt') operators.
  switch (op) {
    case '>':
    case 'gt':
      return value > threshold;
    case '<':
    case 'lt':
      return value < threshold;
    case '>=':
    case 'gte':
      return value >= threshold;
    case '<=':
    case 'lte':
      return value <= threshold;
    case '==':
    case 'eq':
      return value === threshold;
    case '!=':
    case 'neq':
      return value !== threshold;
    default:
      return false;
  }
}

function labelsMatch(actual: Record<string, string>, expected?: Record<string, unknown>): boolean {
  if (!expected) return true;
  return Object.entries(expected).every(([k, v]) => actual[k] === String(v));
}

function decryptConfig(enc: string): Record<string, unknown> {
  if (!enc) return {};
  try {
    return JSON.parse(decryptSecret(enc));
  } catch {
    return {};
  }
}

function snake(camel: string): string {
  return camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

function mapRule(row: Record<string, unknown>): AlertRule {
  return {
    id: Number(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    severity: (row.severity as AlertSeverity) ?? 'warning',
    condition: safeJson(String(row.condition ?? '')),
    enabled: Boolean(row.enabled),
    cooldownSeconds: Number(row.cooldown_seconds ?? 300),
    throttleSeconds: Number(row.throttle_seconds ?? 60),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

/**
 * Restore the polymorphic source id: numeric-looking values become numbers
 * (device/host ids stayed numeric through migration 008), anything else
 * (docker container hex ids) stays a string.
 */
function mapSourceId(v: unknown): number | string {
  const s = String(v);
  return /^\d+$/.test(s) ? Number(s) : s;
}

function mapAlert(row: Record<string, unknown>): AlertRecord {
  return {
    id: Number(row.id),
    ruleId: row.rule_id === null ? null : Number(row.rule_id),
    sourceType: String(row.source_type ?? ''),
    sourceId: row.source_id === null || row.source_id === undefined ? null : mapSourceId(row.source_id),
    message: String(row.message ?? ''),
    severity: (row.severity as AlertSeverity) ?? 'warning',
    status: (row.status as AlertStatus) ?? 'open',
    firstOccurredAt: String(row.first_occurred_at ?? ''),
    lastOccurredAt: String(row.last_occurred_at ?? ''),
    acknowledgedAt: row.acknowledged_at ? String(row.acknowledged_at) : null,
    acknowledgedBy: row.acknowledged_by === null || row.acknowledged_by === undefined ? null : Number(row.acknowledged_by),
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    occurrenceCount: Number(row.occurrence_count ?? 1),
    data: safeJson(String(row.data ?? '')),
  };
}

function safeJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
