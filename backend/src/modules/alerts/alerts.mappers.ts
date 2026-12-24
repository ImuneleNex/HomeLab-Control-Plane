import type { AlertRecord, AlertRule, AlertSeverity, AlertStatus } from './alerts.types.js';

/**
 * Row → domain mappers for the alerting module. Split out of
 * alerts.service.ts; pure functions only.
 */

export function snake(camel: string): string {
  return camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

export function mapRule(row: Record<string, unknown>): AlertRule {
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
export function mapSourceId(v: unknown): number | string {
  const s = String(v);
  return /^\d+$/.test(s) ? Number(s) : s;
}

export function mapAlert(row: Record<string, unknown>): AlertRecord {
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

export function safeJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
