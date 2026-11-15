import { describe, expect, it } from 'vitest';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations, rollbackLast } from '../../src/db/migrations.js';

const REQUIRED_TABLES = [
  'schema_migrations',
  'users',
  'refresh_tokens',
  'audit_logs',
  'devices',
  'device_history',
  'topology_nodes',
  'topology_edges',
  'docker_hosts',
  'managed_hosts',
  'metrics',
  'storage_disks',
  'storage_filesystems',
  'alert_rules',
  'alerts',
  'notification_channels',
  'notifications',
  'automations',
  'automation_runs',
  'events',
  'settings',
  'discovery_runs',
];

describe('database migrations (sqlite)', () => {
  it('applies the initial schema with all tables', async () => {
    const db = createSqliteDb(':memory:');
    const applied = await runMigrations(db, 'sqlite');
    expect(applied).toEqual(['1_init']);

    const tables = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    );
    const names = tables.map((r) => r.name);
    for (const table of REQUIRED_TABLES) {
      expect(names).toContain(table);
    }
    await db.close();
  });

  it('is idempotent on a second run', async () => {
    const db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    const again = await runMigrations(db, 'sqlite');
    expect(again).toEqual([]);
    await db.close();
  });

  it('records applied versions', async () => {
    const db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    const rows = await db.query<{ version: number; name: string }>('SELECT version, name FROM schema_migrations');
    expect(rows).toEqual([{ version: 1, name: 'init' }]);
    await db.close();
  });

  it('rolls back the migration marker', async () => {
    const db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    await rollbackLast(db, 'sqlite');
    const rows = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    expect(rows).toHaveLength(0);
    await db.close();
  });
});
