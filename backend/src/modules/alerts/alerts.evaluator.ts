import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import type { EventsService } from '../events/events.service.js';
import type { MetricsService } from '../monitoring/metrics.service.js';
import type { DeviceRecord, DevicesService } from '../devices/devices.service.js';
import type { StorageService } from '../storage/storage.service.js';
import { logger } from '../../logger.js';
import { compare, labelsMatch } from './alerts.conditions.js';
import type {
  AlertRecord,
  AlertRule,
  AlertSeverity,
  ConditionResult,
  ConditionResultItem,
  DockerClientLike,
  DockerClientsLike,
} from './alerts.types.js';

/**
 * Periodic rule evaluator for the alerting module. Split out of
 * alerts.service.ts: owns the sustained-condition state and the
 * evaluate→upsert→notify pipeline. Notification delivery and alert re-reads
 * are injected as callbacks so the evaluator stays free of service cycles.
 */
export interface AlertEvaluatorDeps {
  db: Db;
  events: EventsService;
  metrics: MetricsService;
  devices: DevicesService;
  storage: StorageService;
  /** Optional Docker client factory (test seam — same pattern as the scanner's injectable SnmpProbe). */
  dockerClients: DockerClientsLike | null;
  listRules: () => Promise<AlertRule[]>;
  notify: (alert: { id: number; message: string; severity: AlertSeverity; data?: Record<string, unknown> }) => Promise<void>;
  getAlert: (id: number) => Promise<AlertRecord | undefined>;
}

export class AlertEvaluator {
  private sustained = new Map<string, number>(); // conditionKey -> startedAt ms

  constructor(private deps: AlertEvaluatorDeps) {}

  /** Drop sustained-condition state once a rule is gone (bounds the map). */
  clearSustainedForRule(ruleId: number): void {
    const prefixes = [`metric:${ruleId}:`, `device:${ruleId}:`, `storage:${ruleId}:`, `docker:${ruleId}:`];
    for (const key of this.sustained.keys()) {
      if (prefixes.some((p) => key.startsWith(p))) this.sustained.delete(key);
    }
  }

  /** Evaluate all enabled rules against live data. Returns created alerts. */
  async evaluateAll(): Promise<AlertRecord[]> {
    const rules = (await this.deps.listRules()).filter((r) => r.enabled);
    const created: AlertRecord[] = [];
    // P3.12: load the device inventory ONCE per 15 s pass — with N device
    // rules, the old code ran listAll() (2+ SELECTs) per rule, i.e. N× more
    // reads of the same table. The snapshot is shared by every rule in this
    // pass; mutations invalidate nothing here because evaluateAll runs on the
    // same cadence as the watchdog and always re-reads the next pass.
    const needsDevices = rules.some(
      (r) => (r.condition as Record<string, unknown> | undefined)?.type === 'device',
    );
    const devices = needsDevices ? await this.deps.devices.listAll() : undefined;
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
    const rows = await this.deps.db.query<Record<string, unknown>>(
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
    const latest = await this.deps.metrics.latest(hostId, [cond.metric]);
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
    const all = devices ?? (await this.deps.devices.listAll());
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
    const hosts = hostId ? [hostId] : (await this.deps.db.query<{ id: number }>('SELECT id FROM managed_hosts')).map((h) => Number(h.id));
    // P3.6: fetch every target host's filesystems in ONE batched query instead
    // of one SELECT per host (the evaluator runs every 15s).
    const byHost = await this.deps.storage.filesystemsForHosts(hosts);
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
      if (this.deps.dockerClients) {
        docker = await this.deps.dockerClients.clientFor(hostId);
      } else {
        const { DockerHostService } = await import('../docker/docker.service.js');
        docker = (await new DockerHostService(this.deps.db, this.deps.events).clientFor(hostId)) as unknown as DockerClientLike;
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
    res: ConditionResultItem,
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
      await this.deps.db.execute(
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
    const rows = await this.deps.db.query<{ id: number }>(
      `INSERT INTO alerts (rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?) RETURNING id`,
      [rule.id, res.sourceType, sourceId, res.message, rule.severity, now, now, JSON.stringify(res.data), now, now],
    );
    const id = Number(rows[0]?.id);
    await this.deps.events.emit({
      type: 'alert.created',
      severity: rule.severity,
      sourceType: 'alert',
      sourceId: id,
      message: res.message,
      data: res.data,
    });
    await this.deps.notify({ id, message: res.message, severity: rule.severity, data: res.data });
    return this.deps.getAlert(id);
  }
}
