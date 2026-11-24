import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import type { Db } from '../../src/db/index.js';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus } from '../../src/bus/eventBus.js';
import { EventsService } from '../../src/modules/events/events.service.js';
import { AuditService, type AuditEntry } from '../../src/modules/audit/audit.service.js';

const DAY_MS = 24 * 3600 * 1000;

describe('events retention + pagination (P2.17)', () => {
  let db: Db;
  let events: EventsService;

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    const bus = createInMemoryBus();
    events = new EventsService(db, bus);
  });

  afterAll(async () => {
    await db.close();
  });

  it('paginates with limit/offset without gaps', async () => {
    for (let i = 0; i < 25; i++) {
      await events.emit({ type: 'test.event', message: `e${i}` });
    }
    const page1 = await events.list(10, undefined, 0);
    const page2 = await events.list(10, undefined, 10);
    expect(page1).toHaveLength(10);
    expect(page2).toHaveLength(10);
    const ids = (es: Array<{ id: string }>) => es.map((e) => Number(e.id));
    // Descending order and disjoint pages.
    expect(ids(page1)[0]!).toBeGreaterThan(ids(page1)[9]!);
    expect(ids(page1).some((id) => ids(page2).includes(id))).toBe(false);
  });

  it('purges events older than the retention window and keeps fresh ones', async () => {
    const old = new Date(Date.now() - 40 * DAY_MS).toISOString();
    await db.execute(
      `INSERT INTO events (type, severity, source_type, source_id, message, data, created_at)
       VALUES ('test.old', 'info', '', '', 'old-event', '{}', ?)`,
      [old],
    );
    const removed = await events.purgeOlderThan(30);
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await db.query('SELECT id FROM events WHERE message = ?', ['old-event'])).toHaveLength(0);
    expect(await db.query('SELECT id FROM events WHERE message = ?', ['e24'])).toHaveLength(1);
  });
});

describe('audit retention + pagination (P2.17)', () => {
  let db: Db;
  let audit: AuditService;

  beforeAll(async () => {
    db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    audit = new AuditService(db);
  });

  afterAll(async () => {
    await db.close();
  });

  it('paginates audit entries with limit/offset', async () => {
    for (let i = 0; i < 12; i++) {
      await audit.record({ action: 'test.action', details: { i } });
    }
    const page1 = await audit.list(5, undefined, 0);
    const page2 = await audit.list(5, undefined, 5);
    expect(page1).toHaveLength(5);
    expect(page2).toHaveLength(5);
    const ids = (es: AuditEntry[]) => es.map((e) => e.id!);
    expect(ids(page1).some((id) => ids(page2).includes(id))).toBe(false);
  });

  it('purges audit entries older than the retention window', async () => {
    const old = new Date(Date.now() - 100 * DAY_MS).toISOString();
    await db.execute(
      `INSERT INTO audit_logs (user_id, action, resource_type, resource_id, ip, user_agent, details, created_at)
       VALUES (NULL, 'old.action', '', '', '', '', '{}', ?)`,
      [old],
    );
    const removed = await audit.purgeOlderThan(90);
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await db.query('SELECT id FROM audit_logs WHERE action = ?', ['old.action'])).toHaveLength(0);
    expect(await db.query('SELECT id FROM audit_logs WHERE action = ?', ['test.action'])).toHaveLength(12);
  });
});
