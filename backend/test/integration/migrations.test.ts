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

  it(`adds alert acknowledge columns (005) (${driver})`, async () => {
    const alertCols = await columnNames(db, 'alerts');
    expect(alertCols).toContain('acknowledged_at');
    expect(alertCols).toContain('acknowledged_by');
  });

  it(`adds FK constraints, unique device IP and token index (006) (${driver})`, async () => {
    // UNIQUE(devices.ip) — replaces the plain ip lookup index from 001.
    expect(await indexNames(db, 'devices')).toContain('uq_devices_ip');
    // Token lookup index for refresh-token validation.
    expect(await indexNames(db, 'refresh_tokens')).toContain('idx_refresh_tokens_hash');
    // topology_nodes.device_id is FK'd to devices.
    const nodeFks =
      driver === 'sqlite'
        ? await db.query<{ table: string; from: string }>('PRAGMA foreign_key_list(topology_nodes)')
        : await db.query<{ table_name: string; column_name: string; foreign_table_name: string }>(
            `SELECT tc.table_name, kcu.column_name, ccu.table_name AS foreign_table_name
             FROM information_schema.table_constraints tc
             JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
             JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
             WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_name = 'topology_nodes'`,
          );
    expect(nodeFks.length).toBeGreaterThan(0);
    if (driver === 'sqlite') {
      expect(String((nodeFks[0] as { table: string }).table)).toBe('devices');
    } else {
      expect(String((nodeFks[0] as { foreign_table_name: string }).foreign_table_name)).toBe('devices');
    }
  });

  it(`enforces the new foreign keys and UNIQUE(devices.ip) (006) (${driver})`, async () => {
    // metrics.host_id must reference an existing managed_hosts row.
    await expect(
      db.execute(
        "INSERT INTO metrics (host_id, name, value, collected_at) VALUES (999999, 'cpu', 1, '2026-01-01T00:00:00.000Z')",
      ),
    ).rejects.toThrow();
    // A second device with the same IP is rejected.
    const now = new Date().toISOString();
    await db.execute(`INSERT INTO devices (name, ip, created_at, updated_at) VALUES ('dup-a', '10.0.0.1', ?, ?)`, [
      now,
      now,
    ]);
    await expect(
      db.execute(`INSERT INTO devices (name, ip, created_at, updated_at) VALUES ('dup-b', '10.0.0.1', ?, ?)`, [
        now,
        now,
      ]),
    ).rejects.toThrow();
  });

  it(`deduplicates legacy duplicate device IPs when 006 applies (${driver})`, async () => {
    const legacy = await freshDb();
    await runMigrations(legacy, driver); // 1..9
    await rollbackLast(legacy, driver); // 009
    await rollbackLast(legacy, driver); // 008
    await rollbackLast(legacy, driver); // 007
    await rollbackLast(legacy, driver); // 006 → 005-era schema (no UNIQUE ip yet)
    const now = new Date().toISOString();
    await legacy.execute(`INSERT INTO devices (name, ip, created_at, updated_at) VALUES ('dup-old', '10.9.9.9', ?, ?)`, [
      now,
      now,
    ]);
    await legacy.execute(`INSERT INTO devices (name, ip, created_at, updated_at) VALUES ('dup-new', '10.9.9.9', ?, ?)`, [
      now,
      now,
    ]);
    // Re-applying 006 keeps the earliest row per IP, then builds UNIQUE(ip).
    await runMigrations(legacy, driver);
    const rows = await legacy.query<{ name: string }>('SELECT name FROM devices WHERE ip = ?', ['10.9.9.9']);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toBe('dup-old');
    await legacy.close();
  });

  it(`is idempotent on a second run (${driver})`, async () => {
    const again = await runMigrations(db, driver);
    expect(again).toEqual([]);
  });

  it(`adds hot-read indexes (007) (${driver})`, async () => {
    // P3.2: the three hot lookups must be backed by composite indexes —
    // metrics GROUP BY + MAX(id) (overview), the alert upsert/cooldown
    // lookup, and edge pair equality (dedupe / findEdgeBetween).
    const metricsIdx = await indexNames(db, 'metrics');
    expect(metricsIdx).toContain('idx_metrics_host_name_id');
    const alertsIdx = await indexNames(db, 'alerts');
    expect(alertsIdx).toContain('idx_alerts_rule_source');
    const edgesIdx = await indexNames(db, 'topology_edges');
    expect(edgesIdx).toContain('idx_topology_edges_src_tgt');
  });

  it(`records applied versions (${driver})`, async () => {
    const rows = await db.query<{ version: number; name: string }>('SELECT version, name FROM schema_migrations');
    expect(rows).toEqual([
      { version: 1, name: 'init' },
      { version: 2, name: 'topology_upgrade' },
      { version: 3, name: 'topology_fixes' },
      { version: 4, name: 'security' },
      { version: 5, name: 'alert_ack' },
      { version: 6, name: 'fk_unique' },
      { version: 7, name: 'indexes' },
      { version: 8, name: 'alerts_source_text' },
      { version: 9, name: 'refresh_token_families' },
    ]);
  });

  it(`adds refresh token family column and index (009) (${driver})`, async () => {
    expect(await columnNames(db, 'refresh_tokens')).toContain('family_id');
    expect(await indexNames(db, 'refresh_tokens')).toContain('idx_refresh_tokens_family');
  });

  it(`widens alerts.source_id to TEXT for polymorphic sources (008) (${driver})`, async () => {
    const type =
      driver === 'sqlite'
        ? (await db.query<{ type: string }>('PRAGMA table_info(alerts)')).find((r) => r.name === 'source_id')?.type
        : (
            await db.query<{ data_type: string }>(
              `SELECT data_type FROM information_schema.columns WHERE table_name = 'alerts' AND column_name = 'source_id'`,
            )
          )[0]?.data_type;
    expect(String(type).toLowerCase()).toBe('text');
    // A docker-style hex source id must survive a round trip.
    const hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdefabcdefabcdefabcd';
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO alerts (source_type, source_id, message, severity, status, first_occurred_at, last_occurred_at, created_at, updated_at)
       VALUES ('docker_container', ?, 'test', 'warning', 'open', ?, ?, ?, ?)`,
      [hex, now, now, now, now],
    );
    const row = await db.queryOne<{ source_id: string }>(
      'SELECT source_id FROM alerts WHERE source_type = ? ORDER BY id DESC LIMIT 1',
      ['docker_container'],
    );
    expect(row?.source_id).toBe(hex);
    await db.execute('DELETE FROM alerts WHERE source_type = ?', ['docker_container']);
  });
});

describe('migration rollback (down scripts)', () => {
  it(`reverses the topology fixes schema on rollback (${driver})`, async () => {
    const db = await freshDb();
    await runMigrations(db, driver);
    await rollbackLast(db, driver); // 009
    await rollbackLast(db, driver); // 008
    await rollbackLast(db, driver); // 007
    await rollbackLast(db, driver); // 006
    await rollbackLast(db, driver); // 005
    await rollbackLast(db, driver); // 004
    await rollbackLast(db, driver); // 003

    // Markers for 009, 008, 007, 006, 005, 004 and 003 are gone.
    const rows = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    expect(rows).toEqual([
      { version: 1 },
      { version: 2 },
    ]);
    expect(await columnNames(db, 'refresh_tokens')).not.toContain('family_id');

    // Columns added by 005 are dropped.
    expect(await columnNames(db, 'alerts')).not.toContain('acknowledged_at');
    expect(await columnNames(db, 'alerts')).not.toContain('acknowledged_by');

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
    await rollbackLast(db, driver); // 009
    await rollbackLast(db, driver); // 008
    await rollbackLast(db, driver); // 007
    await rollbackLast(db, driver); // 006
    await rollbackLast(db, driver); // 005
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
    await rollbackLast(db, driver); // 009
    await rollbackLast(db, driver); // 008
    await rollbackLast(db, driver); // 007
    await rollbackLast(db, driver); // 006
    await rollbackLast(db, driver); // 005
    await rollbackLast(db, driver); // 004
    await rollbackLast(db, driver); // 003
    await rollbackLast(db, driver); // 002

    const applied = await runMigrations(db, driver);
    expect(applied).toEqual(['2_topology_upgrade', '3_topology_fixes', '4_security', '5_alert_ack', '6_fk_unique', '7_indexes', '8_alerts_source_text', '9_refresh_token_families']);

    const nodeCols = await columnNames(db, 'topology_nodes');
    expect(nodeCols).toContain('hidden');
    expect(await indexNames(db, 'topology_nodes')).toContain('uq_topology_nodes_device');
    expect(await columnNames(db, 'users')).toContain('token_epoch');
    expect(await columnNames(db, 'alerts')).toContain('acknowledged_at');
    expect(await columnNames(db, 'alerts')).toContain('acknowledged_by');

    await db.close();
  });

  it(`rolls back the full schema to an empty database (${driver})`, async () => {
    const db = await freshDb();
    await runMigrations(db, driver);
    await rollbackLast(db, driver); // 009
    await rollbackLast(db, driver); // 008
    await rollbackLast(db, driver); // 007
    await rollbackLast(db, driver); // 006
    await rollbackLast(db, driver); // 005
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
