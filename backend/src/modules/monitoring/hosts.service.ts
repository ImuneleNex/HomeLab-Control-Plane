import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { hashToken } from '../../security/password.js';
import { randomBytes } from 'node:crypto';
import type { EventsService } from '../events/events.service.js';

export type HostType = 'agent' | 'node_exporter';

export interface ManagedHostRecord {
  id: number;
  name: string;
  address: string;
  hostType: HostType;
  agentUrl: string;
  scrapeIntervalMs: number;
  enabled: boolean;
  lastOkAt: string | null;
  lastError: string;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedHostInput {
  name: string;
  address: string;
  hostType?: HostType;
  agentUrl?: string;
  scrapeIntervalMs?: number;
  enabled?: boolean;
  /** when provided, regenerates the agent token */
  rotateToken?: boolean;
}

export interface ManagedHostSecret {
  token: string;
  tokenHash: string;
}

export class ManagedHostService {
  constructor(
    private db: Db,
    private events: EventsService,
  ) {}

  async list(): Promise<ManagedHostRecord[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT id, name, address, host_type, agent_url, scrape_interval_ms, enabled, last_ok_at, last_error, created_at, updated_at FROM managed_hosts ORDER BY name',
    );
    return rows.map(mapHost);
  }

  async get(id: number): Promise<ManagedHostRecord | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      'SELECT id, name, address, host_type, agent_url, scrape_interval_ms, enabled, last_ok_at, last_error, created_at, updated_at FROM managed_hosts WHERE id = ?',
      [id],
    );
    return row ? mapHost(row) : undefined;
  }

  /** Find a host by its agent token (used by the agent ingest endpoint). */
  async findByToken(rawToken: string): Promise<ManagedHostRecord | undefined> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT id, name, address, host_type, agent_url, scrape_interval_ms, enabled, last_ok_at, last_error, created_at, updated_at
       FROM managed_hosts WHERE agent_token_hash = ?`,
      [hashToken(rawToken)],
    );
    return row ? mapHost(row) : undefined;
  }

  async create(input: ManagedHostInput, byUserId?: number): Promise<ManagedHostRecord & { agentToken: string }> {
    const token = randomBytes(32).toString('base64url');
    const now = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO managed_hosts
         (name, address, host_type, agent_token_hash, agent_url, scrape_interval_ms, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [
        input.name,
        input.address,
        input.hostType ?? 'agent',
        hashToken(token),
        input.agentUrl ?? '',
        input.scrapeIntervalMs ?? 15000,
        input.enabled === false ? 0 : 1,
        byUserId ?? null,
        now,
        now,
      ],
    );
    const id = Number(rows[0]?.id);
    await this.events.emit({
      type: 'monitoring.host.added',
      severity: 'info',
      sourceType: 'managed_host',
      sourceId: id,
      message: `Добавлен мониторинговый хост ${input.name}`,
    });
    const host = (await this.get(id))!;
    return { ...host, agentToken: token };
  }

  async update(id: number, patch: Partial<ManagedHostInput>): Promise<(ManagedHostRecord & { agentToken?: string }) | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let newToken: string | undefined;
    if (patch.name !== undefined) { sets.push('name = ?'); params.push(patch.name); }
    if (patch.address !== undefined) { sets.push('address = ?'); params.push(patch.address); }
    if (patch.hostType !== undefined) { sets.push('host_type = ?'); params.push(patch.hostType); }
    if (patch.agentUrl !== undefined) { sets.push('agent_url = ?'); params.push(patch.agentUrl); }
    if (patch.scrapeIntervalMs !== undefined) { sets.push('scrape_interval_ms = ?'); params.push(patch.scrapeIntervalMs); }
    if (patch.enabled !== undefined) { sets.push('enabled = ?'); params.push(patch.enabled ? 1 : 0); }
    if (patch.rotateToken) {
      newToken = randomBytes(32).toString('base64url');
      sets.push('agent_token_hash = ?');
      params.push(hashToken(newToken));
    }
    if (sets.length === 0) return this.get(id);
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);
    await this.db.execute(`UPDATE managed_hosts SET ${sets.join(', ')} WHERE id = ?`, params);
    const host = await this.get(id);
    if (!host) return undefined;
    if (newToken) {
      await this.events.emit({
        type: 'monitoring.host.token_rotated',
        severity: 'warning',
        sourceType: 'managed_host',
        sourceId: id,
        message: `Токен агента для ${host.name} заменён`,
      });
      // The raw token is returned ONCE (like at creation) so an operator who
      // lost it can recover by rotating — the server only stores the hash.
      return { ...host, agentToken: newToken };
    }
    return host;
  }

  /**
   * P2.12: removing a host must also purge every dependent row in the same
   * transaction — storage_disks / storage_filesystems were left orphaned
   * (only metrics were cleaned) and would linger forever.
   */
  async remove(id: number): Promise<boolean> {
    let deleted = false;
    await this.db.transaction(async (tx) => {
      const result = await tx.execute('DELETE FROM managed_hosts WHERE id = ?', [id]);
      if (result.changes === 0) return;
      deleted = true;
      await tx.execute('DELETE FROM metrics WHERE host_id = ?', [id]);
      await tx.execute('DELETE FROM storage_disks WHERE host_id = ?', [id]);
      await tx.execute('DELETE FROM storage_filesystems WHERE host_id = ?', [id]);
    });
    return deleted;
  }

  async markOk(id: number, error = ''): Promise<void> {
    await this.db.execute('UPDATE managed_hosts SET last_ok_at = ?, last_error = ?, updated_at = ? WHERE id = ?', [
      nowIso(),
      error,
      nowIso(),
      id,
    ]);
  }

  async markError(id: number, error: string): Promise<void> {
    await this.db.execute('UPDATE managed_hosts SET last_error = ?, updated_at = ? WHERE id = ?', [
      error.slice(0, 1000),
      nowIso(),
      id,
    ]);
  }

  /** All enabled hosts, grouped for the collector loop. */
  async enabled(): Promise<ManagedHostRecord[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT id, name, address, host_type, agent_url, scrape_interval_ms, enabled, last_ok_at, last_error, created_at, updated_at FROM managed_hosts WHERE enabled = 1',
    );
    return rows.map(mapHost);
  }
}

function mapHost(row: Record<string, unknown>): ManagedHostRecord {
  return {
    id: Number(row.id),
    name: String(row.name),
    address: String(row.address),
    hostType: (row.host_type as HostType) ?? 'agent',
    agentUrl: String(row.agent_url ?? ''),
    scrapeIntervalMs: Number(row.scrape_interval_ms ?? 15000),
    enabled: Boolean(row.enabled),
    lastOkAt: row.last_ok_at ? String(row.last_ok_at) : null,
    lastError: String(row.last_error ?? ''),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}
