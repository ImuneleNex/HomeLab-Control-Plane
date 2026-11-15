import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './index.js';
import { nowIso } from './index.js';
import { logger } from '../logger.js';

export type Driver = 'postgres' | 'sqlite';

interface Migration {
  version: number;
  name: string;
  sql: string;
}

function loadMigrations(driver: Driver): Migration[] {
  const dir = join(fileURLToPath(new URL('.', import.meta.url)), 'migrations', driver);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => {
      const match = /^(\d+)_(.+)\.sql$/.exec(file);
      if (!match) throw new Error(`Invalid migration filename: ${file}`);
      return {
        version: Number(match[1]),
        name: match[2]!,
        sql: readFileSync(join(dir, file), 'utf8'),
      };
    })
    .sort((a, b) => a.version - b.version);
}

/** Run all pending migrations. Returns applied migration names. */
export async function runMigrations(db: Db, driver: Driver): Promise<string[]> {
  const migrations = loadMigrations(driver);
  await db.execute(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
  );
  const applied = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
  const appliedVersions = new Set(applied.map((r) => Number(r.version)));

  const run = [];
  for (const m of migrations) {
    if (appliedVersions.has(m.version)) continue;
    await db.transaction(async (tx) => {
      for (const statement of splitStatements(m.sql)) {
        await tx.execute(statement);
      }
      await tx.execute(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        [m.version, m.name, nowIso()],
      );
    });
    run.push(`${m.version}_${m.name}`);
    logger.info({ migration: `${m.version}_${m.name}` }, 'applied migration');
  }
  return run;
}

/** Roll back the most recently applied migration (best effort, per driver). */
export async function rollbackLast(db: Db, driver: Driver): Promise<void> {
  const row = await db.queryOne<{ version: number; name: string }>(
    'SELECT version, name FROM schema_migrations ORDER BY version DESC LIMIT 1',
  );
  if (!row) {
    logger.info('no migrations to roll back');
    return;
  }
  const migrations = loadMigrations(driver);
  const migration = migrations.find((m) => m.version === Number(row.version));
  if (migration) {
    // Down scripts are not maintained; dropping is destructive, so we only
    // remove the marker. Documented in ARCHITECTURE.md.
    logger.warn({ migration: migration.name }, 'rolling back marker only (no down script)');
  }
  await db.execute('DELETE FROM schema_migrations WHERE version = ?', [row.version]);
}

/** Split a migration file into individual statements (semicolon at EOL). */
function splitStatements(sql: string): string[] {
  return sql
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
