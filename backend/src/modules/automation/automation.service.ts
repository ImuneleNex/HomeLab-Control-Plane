import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import type { EventBus, DomainEvent } from '../../bus/eventBus.js';
import type { EventsService } from '../events/events.service.js';
import { MetricsService } from '../monitoring/metrics.service.js';
import { DevicesService, type DeviceRecord } from '../devices/devices.service.js';
import { StorageService } from '../storage/storage.service.js';
import { AlertsService } from '../alerts/alerts.service.js';
import { safeFetch } from '../../security/ssrf.js';
import { logger } from '../../logger.js';

export interface AutomationRecord {
  id: number;
  name: string;
  description: string;
  trigger: Record<string, unknown>;
  condition: Record<string, unknown>;
  actions: Array<Record<string, unknown>>;
  enabled: boolean;
  maxExecutionsPerHour: number;
  cooldownSeconds: number;
  runCount: number;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRunRecord {
  id: number;
  automationId: number;
  /** Scenario name joined from automations (P4.3). */
  automationName: string;
  triggeredAt: string;
  conditionMet: boolean;
  status: 'completed' | 'failed' | 'skipped';
  result: Array<{ action: string; ok: boolean; detail?: string }>;
  error: string;
}

export interface AutomationInput {
  name: string;
  description?: string;
  trigger: Record<string, unknown>;
  condition?: Record<string, unknown>;
  actions: Array<Record<string, unknown>>;
  enabled?: boolean;
  maxExecutionsPerHour?: number;
  cooldownSeconds?: number;
}

const ALLOWED_ACTION_TYPES = ['notify', 'create_alert', 'docker_restart', 'docker_start', 'docker_stop', 'webhook'];

/**
 * Automation engine.
 *
 * Safety rails (required by the spec):
 *  - max executions per hour per automation
 *  - cooldown between runs
 *  - every run is persisted to automation_runs
 *  - actions never call back into the engine (no nested triggering)
 *  - docker actions are rate-limited and audited
 */
export class AutomationService {
  private unsubscribe: (() => void) | null = null;
  private interval: NodeJS.Timeout | null = null;
  private sustained = new Map<string, number>();
  /** Last evaluation time per interval-automation id (P2.6). */
  private intervalLastRun = new Map<number, number>();
  /** P3.11: cached enabled automations for the engine loops (see cachedList). */
  private automationsCache: AutomationRecord[] | null = null;
  /**
   * Engine-local last-run timestamps (automation id → epoch ms). The P3.11
   * cache only refreshes on CRUD mutations, so `automation.lastRunAt` in a
   * cached record goes stale after every run — the cooldown check used to
   * read that stale value and stop working. persistRun updates this map, and
   * the cooldown check takes the MAX of both sources.
   */
  private lastRunMs = new Map<number, number>();
  /** Automations executing right now — prevents overlapping runs of one scenario. */
  private inFlight = new Set<number>();

  constructor(
    private db: Db,
    private bus: EventBus,
    private events: EventsService,
    private metrics: MetricsService,
    private devices: DevicesService,
    private storage: StorageService,
    private alerts: AlertsService,
  ) {}

  // ---------- CRUD ----------

  async list(): Promise<AutomationRecord[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT id, name, description, trigger, condition, actions, enabled,
              max_executions_per_hour, cooldown_seconds, run_count, last_run_at, created_at, updated_at
       FROM automations ORDER BY id`,
    );
    return rows.map(mapAutomation);
  }

  async get(id: number): Promise<AutomationRecord | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT id, name, description, trigger, condition, actions, enabled,
              max_executions_per_hour, cooldown_seconds, run_count, last_run_at, created_at, updated_at
       FROM automations WHERE id = ?`,
      [id],
    );
    return row ? mapAutomation(row) : undefined;
  }

  async create(input: AutomationInput, byUserId?: number): Promise<AutomationRecord> {
    validateAutomation(input);
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO automations
         (name, description, trigger, condition, actions, enabled, max_executions_per_hour,
          cooldown_seconds, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        input.name,
        input.description ?? '',
        JSON.stringify(input.trigger),
        JSON.stringify(input.condition ?? {}),
        JSON.stringify(input.actions),
        input.enabled === false ? 0 : 1,
        input.maxExecutionsPerHour ?? 10,
        input.cooldownSeconds ?? 60,
        byUserId ?? null,
        now,
        now,
      ],
    );
    const id = Number(rows[0]?.id);
    await this.events.emit({
      type: 'automation.created',
      severity: 'info',
      sourceType: 'automation',
      sourceId: id,
      message: `Создан сценарий автоматизации «${input.name}»`,
    });
    this.invalidateAutomationsCache();
    this.refreshSubscriptions();
    return (await this.get(id))!;
  }

  async update(id: number, patch: Partial<AutomationInput>): Promise<AutomationRecord | undefined> {
    if (patch.actions) validateActions(patch.actions);
    if (patch.trigger) validateTrigger(patch.trigger);
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries({
      name: patch.name,
      description: patch.description,
      trigger: patch.trigger ? JSON.stringify(patch.trigger) : undefined,
      condition: patch.condition ? JSON.stringify(patch.condition) : undefined,
      actions: patch.actions ? JSON.stringify(patch.actions) : undefined,
      enabled: patch.enabled === undefined ? undefined : patch.enabled ? 1 : 0,
      maxExecutionsPerHour: patch.maxExecutionsPerHour,
      cooldownSeconds: patch.cooldownSeconds,
    })) {
      if (value !== undefined) {
        sets.push(`${snake(key)} = ?`);
        params.push(value);
      }
    }
    if (sets.length === 0) return this.get(id);
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);
    await this.db.execute(`UPDATE automations SET ${sets.join(', ')} WHERE id = ?`, params);
    this.invalidateAutomationsCache();
    this.refreshSubscriptions();
    return this.get(id);
  }

  async delete(id: number): Promise<boolean> {
    const result = await this.db.execute('DELETE FROM automations WHERE id = ?', [id]);
    this.invalidateAutomationsCache();
    this.refreshSubscriptions();
    return result.changes > 0;
  }

  async runs(automationId?: number, limit = 50): Promise<AutomationRunRecord[]> {
    const rows = automationId
      ? await this.db.query<Record<string, unknown>>(
          `SELECT r.id, r.automation_id, a.name AS automation_name, r.triggered_at, r.condition_met, r.status, r.result, r.error
           FROM automation_runs r
           LEFT JOIN automations a ON a.id = r.automation_id
           WHERE r.automation_id = ? ORDER BY r.id DESC LIMIT ?`,
          [automationId, limit],
        )
      : await this.db.query<Record<string, unknown>>(
          `SELECT r.id, r.automation_id, a.name AS automation_name, r.triggered_at, r.condition_met, r.status, r.result, r.error
           FROM automation_runs r
           LEFT JOIN automations a ON a.id = r.automation_id
           ORDER BY r.id DESC LIMIT ?`,
          [limit],
        );
    return rows.map((r) => ({
      id: Number(r.id),
      automationId: Number(r.automation_id),
      // P4.3: the scenario name rides along (empty when the automation was deleted).
      automationName: String(r.automation_name ?? ''),
      triggeredAt: String(r.triggered_at),
      conditionMet: Boolean(r.condition_met),
      status: (r.status as AutomationRunRecord['status']) ?? 'completed',
      result: safeJsonArray(String(r.result ?? '')),
      error: String(r.error ?? ''),
    }));
  }

  /**
   * P2.7: real dry-run — validates the automation structure and evaluates the
   * condition against live data, but never executes actions or persists a run.
   */
  async dryRun(id: number): Promise<{ ok: boolean; conditionMet: boolean; message: string }> {
    const automation = await this.get(id);
    if (!automation) {
      return { ok: false, conditionMet: false, message: 'automation not found' };
    }
    try {
      validateAutomation({
        name: automation.name,
        description: automation.description,
        trigger: automation.trigger,
        condition: automation.condition,
        actions: automation.actions,
        enabled: automation.enabled,
        maxExecutionsPerHour: automation.maxExecutionsPerHour,
        cooldownSeconds: automation.cooldownSeconds,
      });
    } catch (err) {
      return { ok: false, conditionMet: false, message: (err as Error).message };
    }
    // Evaluate the condition on a throwaway sustained-map so the dry-run does
    // not skew the real engine's sustained-state tracking.
    const saved = this.sustained;
    this.sustained = new Map();
    try {
      const conditionMet = await this.evaluateCondition(automation, {});
      return {
        ok: true,
        conditionMet,
        message: conditionMet
          ? 'условие выполняется — сценарий сработает'
          : 'условие сейчас не выполняется',
      };
    } finally {
      this.sustained = saved;
    }
  }

  // ---------- Engine ----------

  start(): void {
    this.refreshSubscriptions();
    const intervalMs = 15_000;
    this.interval = setInterval(() => {
      this.runIntervalAutomations().catch((err) => logger.error(err, 'interval automation failed'));
    }, intervalMs);
    logger.info('automation engine started');
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    this.lastRunMs.clear();
    this.inFlight.clear();
  }

  /** Rebuild the event subscription based on current automations. */
  refreshSubscriptions(): void {
    this.unsubscribe?.();
    this.unsubscribe = this.bus.subscribe((event) => {
      void this.onEvent(event).catch((err) => logger.error(err, 'automation event handling failed'));
    });
  }

  /**
   * P3.11: engine loops read automations from an in-memory cache instead of
   * one `list()` SELECT per event — during an event storm (hundreds of
   * device.offline events) the old code issued one SELECT per event against a
   * table that only changes via the CRUD routes below. Every mutating method
   * invalidates the cache, so the snapshot can never go stale.
   */
  private async cachedList(): Promise<AutomationRecord[]> {
    if (this.automationsCache === null) {
      this.automationsCache = await this.list();
    }
    return this.automationsCache;
  }

  private invalidateAutomationsCache(): void {
    this.automationsCache = null;
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    const automations = (await this.cachedList()).filter((a) => a.enabled);
    for (const automation of automations) {
      const trigger = automation.trigger;
      if (trigger.type !== 'event') continue;
      if (trigger.eventType && trigger.eventType !== event.type) continue;
      await this.evaluateAndRun(automation, { event });
    }
  }

  private async runIntervalAutomations(): Promise<void> {
    const automations = (await this.cachedList()).filter((a) => a.enabled && a.trigger.type === 'interval');
    const now = Date.now();
    // P3.13: with several device-condition interval automations, each one used
    // to run listAll() (2+ SELECTs) per 15 s tick — share ONE inventory
    // snapshot across the whole pass instead.
    const needsDevices = automations.some(
      (a) => (a.condition as Record<string, unknown> | undefined)?.type === 'device',
    );
    const devices = needsDevices ? await this.devices.listAll() : undefined;
    for (const automation of automations) {
      // P2.6: respect trigger.intervalSeconds — do not evaluate an interval
      // automation more often than its declared interval.
      const intervalSeconds = Number(automation.trigger.intervalSeconds ?? 60);
      const last = this.intervalLastRun.get(automation.id);
      if (last !== undefined && now - last < intervalSeconds * 1000) continue;
      this.intervalLastRun.set(automation.id, now);
      await this.evaluateAndRun(automation, {}, devices);
    }
  }

  /** Evaluate condition and, if met, run actions with all safety rails. */
  private async evaluateAndRun(
    automation: AutomationRecord,
    ctx: { event?: DomainEvent },
    devices?: DeviceRecord[],
  ): Promise<void> {
    // One run at a time per automation: an event storm must not start
    // parallel executions of the same scenario (each would pass the cooldown
    // check before the first one finishes).
    if (this.inFlight.has(automation.id)) return;

    // Cooldown — the engine-local timestamp wins over the (possibly stale)
    // cached record: persistRun updates the DB but only this map refreshes
    // synchronously with every run.
    const dbLast = automation.lastRunAt ? Date.parse(automation.lastRunAt) : 0;
    const lastRun = Math.max(this.lastRunMs.get(automation.id) ?? 0, Number.isNaN(dbLast) ? 0 : dbLast);
    if (lastRun > 0 && Date.now() - lastRun < automation.cooldownSeconds * 1000) {
      return;
    }

    this.inFlight.add(automation.id);
    try {
      // Hourly budget — counts REAL runs only (condition_met = 1). Budget
      // 'skipped' records are observational; counting them too let a storm of
      // skips inflate the counter so far that legitimate runs stayed blocked
      // long after the real ones aged out of the window (starvation).
      const hourAgo = new Date(Date.now() - 3600_000).toISOString();
      const count = await this.db.queryOne<{ n: number }>(
        'SELECT COUNT(*) AS n FROM automation_runs WHERE automation_id = ? AND triggered_at >= ? AND condition_met = 1',
        [automation.id, hourAgo],
      );
      if (Number(count?.n ?? 0) >= automation.maxExecutionsPerHour) {
        await this.persistRun(automation, false, 'skipped', [], 'превышен лимит запусков за час');
        return;
      }

      const conditionMet = await this.evaluateCondition(automation, ctx, devices);
      if (!conditionMet) return;

      const result: AutomationRunRecord['result'] = [];
      let status: AutomationRunRecord['status'] = 'completed';
      let error = '';
      for (const action of automation.actions) {
        try {
          const ok = await this.runAction(automation, action);
          result.push({ action: String(action.type), ok, detail: ok ? undefined : 'action failed' });
          if (!ok) status = 'failed';
        } catch (err) {
          result.push({ action: String(action.type), ok: false, detail: (err as Error).message });
          status = 'failed';
          error = (err as Error).message;
          break;
        }
      }
      await this.persistRun(automation, true, status, result, error);
      await this.events.emit({
        type: 'automation.ran',
        severity: status === 'completed' ? 'info' : 'warning',
        sourceType: 'automation',
        sourceId: automation.id,
        message: `Сценарий «${automation.name}» выполнен (${status})`,
        data: { result },
      });
    } finally {
      this.inFlight.delete(automation.id);
    }
  }

  /** Condition evaluator shared with alerts semantics. */
  private async evaluateCondition(
    automation: AutomationRecord,
    ctx: { event?: DomainEvent },
    devices?: DeviceRecord[],
  ): Promise<boolean> {
    const cond = automation.condition ?? {};
    const type = String(cond.type ?? 'event');
    switch (type) {
      case 'event': {
        if (!ctx.event) return true;
        const eventType = String(cond.eventType ?? '');
        return eventType ? ctx.event.type === eventType : true;
      }
      case 'metric': {
        const hostId = Number(cond.hostId);
        const latest = await this.metrics.latest(hostId, [String(cond.metric)]);
        const sample = latest.find((m) => m.name === cond.metric);
        if (!sample) return false;
        return compare(sample.value, String(cond.op ?? '>'), Number(cond.threshold));
      }
      case 'device': {
        const deviceId = Number(cond.deviceId);
        const device = deviceId ? await this.devices.get(deviceId) : undefined;
        if (deviceId && !device) return false;
        // P3.10: evaluate ALL devices — `list({limit:500})` skipped devices
        // beyond the first 500, so a "any device offline" automation silently
        // missed part of the inventory. P3.13: the interval loop passes the
        // shared per-pass snapshot; standalone calls fall back to listAll().
        const all = device ? [device] : (devices ?? (await this.devices.listAll()));
        const want = String(cond.state ?? 'offline');
        const forSeconds = Number(cond.forSeconds ?? 0);
        for (const d of all) {
          if (d.status !== want) {
            this.sustained.delete(`auto:${automation.id}:device:${d.id}`);
            continue;
          }
          const key = `auto:${automation.id}:device:${d.id}`;
          const start = this.sustained.get(key);
          if (start === undefined) {
            this.sustained.set(key, Date.now());
            return false;
          }
          if (forSeconds <= 0 || Date.now() - start >= forSeconds * 1000) {
            this.sustained.delete(key);
            return true;
          }
        }
        return false;
      }
      case 'storage': {
        const hostId = Number(cond.hostId);
        const mount = String(cond.mount ?? '');
        const metric = String(cond.metric ?? 'disk.usage_percent');
        const fss = await this.storage.filesystems(hostId);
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
          if (compare(value, String(cond.op ?? '>'), Number(cond.threshold))) return true;
        }
        return false;
      }
      case 'docker': {
        const { DockerHostService } = await import('../docker/docker.service.js');
        const dockerHosts = new DockerHostService(this.db, this.events);
        try {
          const docker = await dockerHosts.clientFor(Number(cond.hostId));
          const containers = await docker.listContainers({ all: true });
          const want = String(cond.state ?? 'exited');
          const namePattern = cond.namePattern ? new RegExp(String(cond.namePattern)) : null;
          return containers.some((c) => {
            const name = String((c.Names as string[])?.[0] ?? '').replace(/^\//, '');
            if (namePattern && !namePattern.test(name)) return false;
            return String(c.State ?? '') === want;
          });
        } catch {
          return false;
        }
      }
      default:
        return false;
    }
  }

  private async runAction(automation: AutomationRecord, action: Record<string, unknown>): Promise<boolean> {
    const type = String(action.type);
    switch (type) {
      case 'notify': {
        const channelId = Number(action.channelId);
        const message = String(action.message ?? `Сценарий «${automation.name}»`);
        const channel = await this.alerts.getChannel(channelId);
        if (!channel) throw new Error('channel not found');
        await this.alerts.sendToChannel(channel, {
          title: `Автоматизация: ${automation.name}`,
          severity: 'info',
          message,
        });
        return true;
      }
      case 'create_alert': {
        const now = nowIso();
        const severity = String(action.severity ?? 'warning');
        const message = String(action.message ?? automation.name);
        const rows = await this.db.query<{ id: number }>(
          `INSERT INTO alerts (rule_id, source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, data, created_at, updated_at)
           VALUES (NULL, 'automation', ?, ?, ?, 'open', ?, ?, ?, ?, ?) RETURNING id`,
          [automation.id, message, severity, now, now, JSON.stringify({ automationId: automation.id }), now, now],
        );
        await this.events.emit({
          type: 'alert.created',
          severity: severity as 'info' | 'warning' | 'critical',
          sourceType: 'alert',
          sourceId: Number(rows[0]?.id),
          message,
          data: { automationId: automation.id },
        });
        return true;
      }
      case 'docker_restart':
      case 'docker_start':
      case 'docker_stop': {
        const { DockerHostService } = await import('../docker/docker.service.js');
        const dockerHosts = new DockerHostService(this.db, this.events);
        const docker = await dockerHosts.clientFor(Number(action.hostId));
        const containers = await docker.listContainers({ all: true });
        const name = String(action.containerName ?? '');
        const container = containers.find((c) => String((c.Names as string[])?.[0] ?? '').replace(/^\//, '') === name);
        if (!container) throw new Error(`container not found: ${name}`);
        const cid = String(container.Id);
        if (type === 'docker_restart') await docker.getContainer(cid).restart({ t: 10 });
        if (type === 'docker_start') await docker.getContainer(cid).start();
        if (type === 'docker_stop') await docker.getContainer(cid).stop({ t: 10 });
        await this.events.emit({
          type: 'automation.docker_action',
          severity: 'info',
          sourceType: 'automation',
          sourceId: automation.id,
          message: `${type}: ${name}`,
          data: { container: name },
        });
        return true;
      }
      case 'webhook': {
        const url = String(action.url ?? '');
        const payload = action.payload ?? { message: automation.name };
        // safeFetch validates the target, pins the validated DNS addresses and
        // refuses redirects; the timeout bounds a dead receiver.
        const res = await safeFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          // Bound the outbound call so a dead receiver cannot hang the engine.
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`webhook HTTP ${res.status}`);
        return true;
      }
      default:
        throw new Error(`unsupported action: ${type}`);
    }
  }

  private async persistRun(
    automation: AutomationRecord,
    conditionMet: boolean,
    status: AutomationRunRecord['status'],
    result: AutomationRunRecord['result'],
    error: string,
  ): Promise<void> {
    const now = nowIso();
    // The run record itself is always persisted (observability), but
    // run_count / last_run_at track REAL runs only — skipped attempts must
    // not inflate the counters the budget and cooldown are measured against.
    await this.db.execute(
      `INSERT INTO automation_runs (automation_id, triggered_at, condition_met, status, result, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [automation.id, now, conditionMet ? 1 : 0, status, JSON.stringify(result), error, now],
    );
    if (conditionMet) {
      await this.db.execute('UPDATE automations SET run_count = run_count + 1, last_run_at = ? WHERE id = ?', [
        now,
        automation.id,
      ]);
      // Engine-local cooldown source (see lastRunMs above).
      this.lastRunMs.set(automation.id, Date.now());
    }
  }
}

// ---------- validation ----------

function validateAutomation(input: AutomationInput): void {
  if (!input.name?.trim()) throw Object.assign(new Error('automation name required'), { statusCode: 400 });
  validateTrigger(input.trigger);
  validateActions(input.actions);
  const actions = input.actions;
  if (actions.some((a) => ['docker_restart', 'docker_start', 'docker_stop'].includes(String(a.type)))) {
    if (Number(input.maxExecutionsPerHour ?? 10) > 60) {
      throw Object.assign(new Error('max_executions_per_hour must be ≤ 60 for docker actions'), { statusCode: 400 });
    }
  }
}

function validateTrigger(trigger: Record<string, unknown>): void {
  const type = String(trigger.type ?? '');
  if (!['event', 'interval'].includes(type)) {
    throw Object.assign(new Error('trigger.type must be event|interval'), { statusCode: 400 });
  }
  // P2.6: interval triggers must declare a sane intervalSeconds (the engine
  // honours it), previously only `type` was checked.
  if (type === 'interval') {
    const intervalSeconds = Number(trigger.intervalSeconds ?? 60);
    if (!Number.isFinite(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 86400) {
      throw Object.assign(new Error('trigger.intervalSeconds must be between 1 and 86400'), { statusCode: 400 });
    }
  }
}

function validateActions(actions: Array<Record<string, unknown>>): void {
  if (!Array.isArray(actions) || actions.length === 0) {
    throw Object.assign(new Error('at least one action required'), { statusCode: 400 });
  }
  for (const a of actions) {
    if (!ALLOWED_ACTION_TYPES.includes(String(a.type))) {
      throw Object.assign(new Error(`unsupported action type: ${a.type}`), { statusCode: 400 });
    }
  }
}

export function compare(value: number, op: string, threshold: number): boolean {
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
      // P2.6: documented in API.md but never implemented.
      return value !== threshold;
    default:
      return false;
  }
}

function snake(camel: string): string {
  return camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

function mapAutomation(row: Record<string, unknown>): AutomationRecord {
  return {
    id: Number(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    trigger: safeJsonObj(String(row.trigger ?? '')),
    condition: safeJsonObj(String(row.condition ?? '')),
    actions: safeJsonArr(String(row.actions ?? '')),
    enabled: Boolean(row.enabled),
    maxExecutionsPerHour: Number(row.max_executions_per_hour ?? 10),
    cooldownSeconds: Number(row.cooldown_seconds ?? 60),
    runCount: Number(row.run_count ?? 0),
    lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function safeJsonObj(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function safeJsonArr(raw: string): Array<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeJsonArray(raw: string): Array<{ action: string; ok: boolean; detail?: string }> {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
