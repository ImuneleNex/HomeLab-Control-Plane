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
  'topology_interfaces',
  'topology_groups',
  'topology_node_groups',
  'topology_history',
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
    expect(applied).toEqual(['1_init', '2_topology_upgrade', '3_topology_fixes']);

    const tables = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    );
    const names = tables.map((r) => r.name);
    for (const table of REQUIRED_TABLES) {
      expect(names).toContain(table);
    }
    await db.close();
  });

  it('adds topology upgrade columns', async () => {
    const db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    const cols = await db.query<{ name: string }>('PRAGMA table_info(devices)');
    const names = cols.map((r) => r.name);
    expect(names).toContain('model');
    expect(names).toContain('type_source');
    expect(names).toContain('type_confidence');
    expect(names).toContain('subnet');
    const edgeCols = await db.query<{ name: string }>('PRAGMA table_info(topology_edges)');
    const edgeNames = edgeCols.map((r) => r.name);
    expect(edgeNames).toContain('source_interface');
    expect(edgeNames).toContain('target_interface');
    expect(edgeNames).toContain('speed_mbps');
    expect(edgeNames).toContain('link_type');
    expect(edgeNames).toContain('confidence');
    await db.close();
  });

  it('adds topology fixes columns (hidden + provenance)', async () => {
    const db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    const cols = await db.query<{ name: string }>('PRAGMA table_info(topology_nodes)');
    const names = cols.map((r) => r.name);
    expect(names).toContain('hidden');
    expect(names).toContain('type_source');
    expect(names).toContain('label_source');
    // Unique indexes from migration 003 exist.
    const indexes = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'uq_topology_%'",
    );
    const idxNames = indexes.map((r) => r.name);
    expect(idxNames).toContain('uq_topology_nodes_device');
    expect(idxNames).toContain('uq_topology_edges_pair');
    expect(idxNames).toContain('uq_topology_interfaces_node_name');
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
    expect(rows).toEqual([
      { version: 1, name: 'init' },
      { version: 2, name: 'topology_upgrade' },
      { version: 3, name: 'topology_fixes' },
    ]);
    await db.close();
  });

  it('rolls back the migration marker', async () => {
    const db = createSqliteDb(':memory:');
    await runMigrations(db, 'sqlite');
    await rollbackLast(db, 'sqlite');
    const rows = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    expect(rows).toEqual([
      { version: 1 },
      { version: 2 },
    ]);
    await db.close();
  });
});
