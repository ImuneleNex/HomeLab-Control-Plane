import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { createPostgresDb } from '../../src/db/postgres.js';
import { runMigrations, rollbackLast, type Driver } from '../../src/db/migrations.js';
import type { Db } from '../../src/db/index.js';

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

/** Dialect under test: Postgres when DATABASE_URL is set (CI), else SQLite. */
const url = process.env.DATABASE_URL;
const driver: Driver = url ? 'postgres' : 'sqlite';

async function freshDb(): Promise<Db> {
  if (driver === 'postgres') {
    const db = createPostgresDb(url!, 10);
    await db.execute('DROP SCHEMA IF EXISTS public CASCADE');
    await db.execute('CREATE SCHEMA public');
    return db;
  }
  return createSqliteDb(':memory:');
}

async function columnNames(db: Db, table: string): Promise<string[]> {
  if (driver === 'sqlite') {
    const rows = await db.query<{ name: string }>(`PRAGMA table_info(${table})`);
    return rows.map((r) => r.name);
  }
  const rows = await db.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = $1`,
    [table],
  );
  return rows.map((r) => r.column_name);
}

async function indexNames(db: Db, table: string): Promise<string[]> {
  if (driver === 'sqlite') {
    const rows = await db.query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name = ?`,
      [table],
    );
    return rows.map((r) => r.name);
  }
  const rows = await db.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE tablename = $1`,
    [table],
  );
  return rows.map((r) => r.indexname);
}

describe('database migrations', () => {
  let db: Db;

  beforeAll(async () => {
    db = await freshDb();
    await runMigrations(db, driver);
  });

  afterAll(async () => {
    await db.close();
  });

  it(`applies the initial schema with all tables (${driver})`, async () => {
    const applied = await runMigrations(db, driver);
    expect(applied).toEqual([]); // already applied in beforeAll

    const tables = await db.query<{ name: string }>(
      driver === 'sqlite'
        ? "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        : `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const names = tables.map((r) => r.name);
    for (const table of REQUIRED_TABLES) {
      expect(names).toContain(table);
    }
  });

  it(`adds topology upgrade columns (${driver})`, async () => {
    const deviceCols = await columnNames(db, 'devices');
    for (const col of ['model', 'type_source', 'type_confidence', 'subnet']) {
      expect(deviceCols).toContain(col);
    }
    const edgeCols = await columnNames(db, 'topology_edges');
    for (const col of ['source_interface', 'target_interface', 'speed_mbps', 'link_type', 'confidence']) {
      expect(edgeCols).toContain(col);
    }
  });

  it(`adds topology fixes columns (hidden + provenance) (${driver})`, async () => {
    const nodeCols = await columnNames(db, 'topology_nodes');
    for (const col of ['hidden', 'type_source', 'label_source']) {
      expect(nodeCols).toContain(col);
    }
    const indexes = await indexNames(db, 'topology_nodes');
    expect(indexes).toContain('uq_topology_nodes_device');
    const edgeIdx = await indexNames(db, 'topology_edges');
    expect(edgeIdx).toContain('uq_topology_edges_pair');
    const ifaceIdx = await indexNames(db, 'topology_interfaces');
    expect(ifaceIdx).toContain('uq_topology_interfaces_node_name');
  });

  it(`adds P1 security columns (004) (${driver})`, async () => {
    const userCols = await columnNames(db, 'users');
    expect(userCols).toContain('token_epoch');
    const hostCols = await columnNames(db, 'docker_hosts');
    expect(hostCols).toContain('tls_reject_unauthorized');
  });

  it(`is idempotent on a second run (${driver})`, async () => {
    const again = await runMigrations(db, driver);
    expect(again).toEqual([]);
  });

  it(`records applied versions (${driver})`, async () => {
    const rows = await db.query<{ version: number; name: string }>('SELECT version, name FROM schema_migrations');
    expect(rows).toEqual([
      { version: 1, name: 'init' },
      { version: 2, name: 'topology_upgrade' },
      { version: 3, name: 'topology_fixes' },
      { version: 4, name: 'security' },
    ]);
  });
});

describe('migration rollback (down scripts)', () => {
  it(`reverses the topology fixes schema on rollback (${driver})`, async () => {
    const db = await freshDb();
    await runMigrations(db, driver);
    await rollbackLast(db, driver); // 004
    await rollbackLast(db, driver); // 003

    // Markers for 004 and 003 are gone.
    const rows = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    expect(rows).toEqual([
      { version: 1 },
      { version: 2 },
    ]);

    // Columns added by 004 are dropped.
    expect(await columnNames(db, 'users')).not.toContain('token_epoch');
    expect(await columnNames(db, 'docker_hosts')).not.toContain('tls_reject_unauthorized');

    // Columns added by 003 are dropped.
    const nodeCols = await columnNames(db, 'topology_nodes');
    expect(nodeCols).not.toContain('hidden');
    expect(nodeCols).not.toContain('type_source');
    expect(nodeCols).not.toContain('label_source');

    // Unique indexes created by 003 are dropped.
    expect(await indexNames(db, 'topology_nodes')).not.toContain('uq_topology_nodes_device');
    expect(await indexNames(db, 'topology_edges')).not.toContain('uq_topology_edges_pair');
    expect(await indexNames(db, 'topology_interfaces')).not.toContain('uq_topology_interfaces_node_name');

    await db.close();
  });

  it(`reverses the topology upgrade schema on a second rollback (${driver})`, async () => {
    const db = await freshDb();
    await runMigrations(db, driver);
    await rollbackLast(db, driver); // 004
    await rollbackLast(db, driver); // 003
    await rollbackLast(db, driver); // 002

    const rows = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    expect(rows).toEqual([{ version: 1 }]);

    const deviceCols = await columnNames(db, 'devices');
    expect(deviceCols).not.toContain('model');
    expect(deviceCols).not.toContain('type_source');
    expect(deviceCols).not.toContain('type_confidence');
    expect(deviceCols).not.toContain('subnet');

    const edgeCols = await columnNames(db, 'topology_edges');
    expect(edgeCols).not.toContain('source_interface');
    expect(edgeCols).not.toContain('speed_mbps');

    // Tables created by 002 are dropped.
    const tables = await db.query<{ name: string }>(
      driver === 'sqlite'
        ? "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        : `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const names = tables.map((r) => r.name);
    expect(names).not.toContain('topology_interfaces');
    expect(names).not.toContain('topology_groups');
    expect(names).not.toContain('topology_history');

    await db.close();
  });

  it(`re-applies rolled back migrations cleanly (${driver})`, async () => {
    const db = await freshDb();
    await runMigrations(db, driver);
    await rollbackLast(db, driver); // 004
    await rollbackLast(db, driver); // 003
    await rollbackLast(db, driver); // 002

    const applied = await runMigrations(db, driver);
    expect(applied).toEqual(['2_topology_upgrade', '3_topology_fixes', '4_security']);

    const nodeCols = await columnNames(db, 'topology_nodes');
    expect(nodeCols).toContain('hidden');
    expect(await indexNames(db, 'topology_nodes')).toContain('uq_topology_nodes_device');
    expect(await columnNames(db, 'users')).toContain('token_epoch');

    await db.close();
  });

  it(`rolls back the full schema to an empty database (${driver})`, async () => {
    const db = await freshDb();
    await runMigrations(db, driver);
    await rollbackLast(db, driver); // 004
    await rollbackLast(db, driver); // 003
    await rollbackLast(db, driver); // 002
    await rollbackLast(db, driver); // 001

    const rows = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    expect(rows).toEqual([]);

    const tables = await db.query<{ name: string }>(
      driver === 'sqlite'
        ? "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        : `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const names = tables.map((r) => r.name);
    expect(names).toEqual(['schema_migrations']);

    await db.close();
  });
});
