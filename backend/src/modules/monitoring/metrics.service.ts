import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';

export interface MetricSample {
  name: string;
  value: number;
  unit?: string;
  labels?: Record<string, string>;
}

export interface StoredMetric {
  id: number;
  hostId: number;
  name: string;
  value: number;
  unit: string;
  labels: Record<string, string>;
  collectedAt: string;
}

export class MetricsService {
  constructor(private db: Db) {}

  /** Batch-insert samples for one host. */
  async ingest(hostId: number, samples: MetricSample[]): Promise<number> {
    if (samples.length === 0) return 0;
    const now = nowIso();
    await this.db.transaction(async (tx) => {
      for (const s of samples) {
        if (!Number.isFinite(s.value)) continue;
        await tx.execute(
          'INSERT INTO metrics (host_id, name, value, unit, labels, collected_at) VALUES (?, ?, ?, ?, ?, ?)',
          [hostId, s.name, s.value, s.unit ?? '', JSON.stringify(s.labels ?? {}), now],
        );
      }
    });
    return samples.length;
  }

  /** Latest value per metric name for a host. */
  async latest(hostId: number, names?: string[]): Promise<StoredMetric[]> {
    if (names && names.length > 0) {
      const placeholders = names.map(() => '?').join(',');
      const rows = await this.db.query<Record<string, unknown>>(
        `SELECT m.id, m.host_id, m.name, m.value, m.unit, m.labels, m.collected_at
         FROM metrics m
         JOIN (SELECT name, MAX(id) AS maxid FROM metrics WHERE host_id = ? AND name IN (${placeholders}) GROUP BY name) latest
           ON latest.maxid = m.id
         ORDER BY m.name`,
        [hostId, ...names],
      );
      return rows.map(mapMetric);
    }
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT m.id, m.host_id, m.name, m.value, m.unit, m.labels, m.collected_at
       FROM metrics m
       JOIN (SELECT name, MAX(id) AS maxid FROM metrics WHERE host_id = ? GROUP BY name) latest
         ON latest.maxid = m.id
       ORDER BY m.name`,
      [hostId],
    );
    return rows.map(mapMetric);
  }

  /** Time series for a metric over a window. */
  async range(hostId: number, name: string, fromIso: string, toIso: string, limit = 2000): Promise<StoredMetric[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT id, host_id, name, value, unit, labels, collected_at
       FROM metrics
       WHERE host_id = ? AND name = ? AND collected_at >= ? AND collected_at <= ?
       ORDER BY id ASC LIMIT ?`,
      [hostId, name, fromIso, toIso, limit],
    );
    return rows.map(mapMetric);
  }

  /** Latest metrics across all hosts (used by the dashboard overview). */
  async latestByHost(): Promise<Map<number, Map<string, StoredMetric>>> {
    const hosts = await this.db.query<{ id: number }>('SELECT id FROM managed_hosts');
    const result = new Map<number, Map<string, StoredMetric>>();
    for (const h of hosts) {
      const latest = await this.latest(Number(h.id));
      result.set(Number(h.id), new Map(latest.map((m) => [m.name, m])));
    }
    return result;
  }

  /** Delete metrics older than the retention window. Returns rows removed. */
  async cleanupOlderThan(retentionDays: number): Promise<number> {
    const cutoff = new Date(Date.now() - retentionDays * 86400_000).toISOString();
    const result = await this.db.execute('DELETE FROM metrics WHERE collected_at < ?', [cutoff]);
    return result.changes;
  }

  /** List distinct metric names for a host. */
  async metricNames(hostId: number): Promise<string[]> {
    const rows = await this.db.query<{ name: string }>(
      'SELECT DISTINCT name FROM metrics WHERE host_id = ? ORDER BY name',
      [hostId],
    );
    return rows.map((r) => r.name);
  }
}

function mapMetric(row: Record<string, unknown>): StoredMetric {
  return {
    id: Number(row.id),
    hostId: Number(row.host_id),
    name: String(row.name),
    value: Number(row.value),
    unit: String(row.unit ?? ''),
    labels: safeJson(String(row.labels ?? '')),
    collectedAt: String(row.collected_at),
  };
}

function safeJson(raw: string): Record<string, string> {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export { nowIso };
