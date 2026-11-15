import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';

export interface AuditEntry {
  id?: number;
  userId?: number;
  action: string;
  resourceType?: string;
  resourceId?: string;
  ip?: string;
  userAgent?: string;
  details?: Record<string, unknown>;
  createdAt?: string;
}

export class AuditService {
  constructor(private db: Db) {}

  /** Record a user action. Never stores passwords or tokens. */
  async record(entry: AuditEntry): Promise<void> {
    const safeDetails = { ...(entry.details ?? {}) };
    stripSecrets(safeDetails);
    await this.db.execute(
      `INSERT INTO audit_logs (user_id, action, resource_type, resource_id, ip, user_agent, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.userId ?? null,
        entry.action,
        entry.resourceType ?? '',
        entry.resourceId ?? '',
        entry.ip ?? '',
        entry.userAgent ?? '',
        JSON.stringify(safeDetails),
        entry.createdAt ?? nowIso(),
      ],
    );
  }

  async list(limit = 100, userId?: number): Promise<AuditEntry[]> {
    const rows = await this.db.query<{
      id: number;
      user_id: number | null;
      action: string;
      resource_type: string;
      resource_id: string;
      ip: string;
      user_agent: string;
      details: string;
      created_at: string;
    }>(
      userId
        ? 'SELECT id, user_id, action, resource_type, resource_id, ip, user_agent, details, created_at FROM audit_logs WHERE user_id = ? ORDER BY id DESC LIMIT ?'
        : 'SELECT id, user_id, action, resource_type, resource_id, ip, user_agent, details, created_at FROM audit_logs ORDER BY id DESC LIMIT ?',
      userId ? [userId, limit] : [limit],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      userId: r.user_id ?? undefined,
      action: r.action,
      resourceType: r.resource_type,
      resourceId: r.resource_id,
      ip: r.ip,
      userAgent: r.user_agent,
      details: safeJson(r.details),
      createdAt: r.created_at,
    }));
  }
}

function safeJson(raw: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function stripSecrets(obj: Record<string, unknown>): void {
  const keys = Object.keys(obj);
  for (const key of keys) {
    const k = key.toLowerCase();
    if (k.includes('password') || k.includes('secret') || k.includes('token') || k.includes('key')) {
      delete obj[key];
    } else if (obj[key] && typeof obj[key] === 'object') {
      stripSecrets(obj[key] as Record<string, unknown>);
    }
  }
}
