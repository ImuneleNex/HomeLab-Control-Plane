import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import type { EventBus, DomainEvent, Severity } from '../../bus/eventBus.js';

export interface NewEventInput {
  type: string;
  severity?: Severity;
  sourceType?: string;
  sourceId?: string | number;
  message: string;
  data?: Record<string, unknown>;
}

/**
 * Event feed: persists every event and publishes it on the bus for
 * WebSocket fan-out, alert evaluation and automation triggers.
 */
export class EventsService {
  constructor(
    private db: Db,
    private bus: EventBus,
  ) {}

  async emit(input: NewEventInput): Promise<DomainEvent> {
    const createdAt = nowIso();
    const severity = input.severity ?? 'info';
    const sourceType = input.sourceType ?? '';
    const sourceId = input.sourceId === undefined ? '' : String(input.sourceId);

    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO events (type, severity, source_type, source_id, message, data, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [input.type, severity, sourceType, sourceId, input.message, JSON.stringify(input.data ?? {}), createdAt],
    );
    const event: DomainEvent = {
      id: String(rows[0]?.id ?? ''),
      type: input.type,
      severity,
      sourceType,
      sourceId,
      message: input.message,
      data: input.data,
      createdAt,
    };
    this.bus.publish(event);
    return event;
  }

  async list(limit = 100, sinceId?: string): Promise<DomainEvent[]> {
    const rows = await this.db.query<{
      id: number;
      type: string;
      severity: string;
      source_type: string;
      source_id: string;
      message: string;
      data: string;
      created_at: string;
    }>(
      sinceId
        ? 'SELECT id, type, severity, source_type, source_id, message, data, created_at FROM events WHERE id > ? ORDER BY id DESC LIMIT ?'
        : 'SELECT id, type, severity, source_type, source_id, message, data, created_at FROM events ORDER BY id DESC LIMIT ?',
      sinceId ? [Number(sinceId), limit] : [limit],
    );
    return rows.map((r) => ({
      id: String(r.id),
      type: r.type,
      severity: r.severity as Severity,
      sourceType: r.source_type,
      sourceId: r.source_id,
      message: r.message,
      data: safeJson(r.data),
      createdAt: r.created_at,
    }));
  }

  async latest(): Promise<number> {
    const row = await this.db.queryOne<{ max: number }>('SELECT COALESCE(MAX(id), 0) AS max FROM events');
    return Number(row?.max ?? 0);
  }
}

export function safeJson(raw: string): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
