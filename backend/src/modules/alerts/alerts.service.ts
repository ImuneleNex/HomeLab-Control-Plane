import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import type { EventsService } from '../events/events.service.js';
import type { MetricsService } from '../monitoring/metrics.service.js';
import type { DeviceRecord, DevicesService } from '../devices/devices.service.js';
import type { StorageService } from '../storage/storage.service.js';
import { logger } from '../../logger.js';
import { AlertEvaluator } from './alerts.evaluator.js';
import { validateCondition } from './alerts.conditions.js';
import { decryptConfig, deliverToChannel, encryptConfig, validateChannel } from './alerts.channels.js';
import { mapAlert, mapRule, snake } from './alerts.mappers.js';
import type {
  AlertRecord,
  AlertRule,
  AlertSeverity,
  AlertStatus,
  ChannelInput,
  ChannelType,
  ConditionResult,
  DockerClientsLike,
  NotificationChannelRecord,
  NotificationDelivery,
} from './alerts.types.js';

// Public type surface re-exported for consumers (routes, tests, automation)
// so they keep a single import point.
export type {
  AlertRecord,
  AlertRule,
  AlertSeverity,
  AlertStatus,
  ChannelInput,
  ChannelType,
  ConditionResult,
  DockerClientLike,
  DockerClientsLike,
  NotificationChannelRecord,
  NotificationDelivery,
} from './alerts.types.js';

/**
 * Alerting: rules, alert lifecycle, notification channels and the
 * periodic condition evaluator.
 *
 * The evaluator lives in alerts.evaluator.ts, channel delivery in
 * alerts.channels.ts, validation in alerts.conditions.ts and row mappers in
 * alerts.mappers.ts — this class is the stable service surface used by the
 * routes, the container and the automation module.
 */
export class AlertsService {
  private evaluator: AlertEvaluator;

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
    dockerClients: DockerClientsLike | null = null,
  ) {
    this.evaluator = new AlertEvaluator({
      db,
      events,
      metrics,
      devices,
      storage,
      dockerClients,
      listRules: () => this.listRules(),
      notify: (alert) => this.notifyChannels(alert),
      getAlert: (id) => this.getAlert(id),
    });
  }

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
      this.evaluator.clearSustainedForRule(id);
    }
    return result.changes > 0;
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
        encryptConfig(input.config),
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
      [merged.name, merged.type, encryptConfig(merged.config), merged.enabled === false ? 0 : 1, nowIso(), id],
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

  // ---------- Evaluator (delegates to alerts.evaluator.ts) ----------

  /** Evaluate all enabled rules against live data. Returns created alerts. */
  async evaluateAll(): Promise<AlertRecord[]> {
    return this.evaluator.evaluateAll();
  }

  /** Evaluate a single rule (used by tests and the automation dry-runs). */
  async evaluateRule(rule: AlertRule, devices?: DeviceRecord[]): Promise<ConditionResult> {
    return this.evaluator.evaluateRule(rule, devices);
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
    // (each send is individually bounded by the 5 s notify timeout).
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
    return deliverToChannel(channel, payload);
  }
}
