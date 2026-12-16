import { readdirSync, readFileSync, existsSync } from 'node:fs';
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
  /** Optional down script that reverses this migration's schema changes. */
  down?: string;
}

function loadMigrations(driver: Driver): Migration[] {
  const dir = join(fileURLToPath(new URL('.', import.meta.url)), 'migrations', driver);
  const downDir = join(dir, 'down');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => {
      const match = /^(\d+)_(.+)\.sql$/.exec(file);
      if (!match) throw new Error(`Invalid migration filename: ${file}`);
      const version = Number(match[1]);
      const name = match[2]!;
      const downFile = join(downDir, file);
      return {
        version,
        name,
        sql: readFileSync(join(dir, file), 'utf8'),
        down: existsSync(downFile) ? readFileSync(downFile, 'utf8') : undefined,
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
    // P2.18: SQLite table rebuilds (adding FKs to existing tables) must run
    // with foreign key checks disabled — the pragma is a no-op inside the
    // transaction, so such migrations opt out via a `-- fk:off` header.
    const fkOff = driver === 'sqlite' && /^--\s*fk:off\b/m.test(m.sql);
    if (fkOff) await db.execute('PRAGMA foreign_keys = OFF');
    try {
      await db.transaction(async (tx) => {
        for (const statement of splitStatements(m.sql)) {
          await tx.execute(statement);
        }
        await tx.execute(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          [m.version, m.name, nowIso()],
        );
      });
    } finally {
      if (fkOff) await db.execute('PRAGMA foreign_keys = ON');
    }
    run.push(`${m.version}_${m.name}`);
    logger.info({ migration: `${m.version}_${m.name}` }, 'applied migration');
  }
  return run;
}

/** Roll back the most recently applied migration using its down script. */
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
  if (migration?.down) {
    const fkOff = driver === 'sqlite' && /^--\s*fk:off\b/m.test(migration.down);
    if (fkOff) await db.execute('PRAGMA foreign_keys = OFF');
    try {
      await db.transaction(async (tx) => {
        for (const statement of splitStatements(migration.down!)) {
          await tx.execute(statement);
        }
        await tx.execute('DELETE FROM schema_migrations WHERE version = ?', [row.version]);
      });
    } finally {
      if (fkOff) await db.execute('PRAGMA foreign_keys = ON');
    }
    logger.info({ migration: migration.name }, 'rolled back with down script');
    return;
  }
  // No down script for this migration: fall back to removing the marker only.
  logger.warn({ migration: row.name }, 'rolling back marker only (no down script)');
  await db.execute('DELETE FROM schema_migrations WHERE version = ?', [row.version]);
}

/**
 * Split a migration file into individual statements. Semicolons inside
 * strings, quoted identifiers, line/block comments, PostgreSQL dollar-quoted
 * bodies (`$$ ... $$` / `$tag$ ... $tag$`) and `CREATE TRIGGER ... BEGIN ...
 * END;` bodies are not statement separators.
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  let single = false;
  let double = false;
  let lineComment = false;
  let blockDepth = 0;
  let dollarTag: string | null = null;
  let word = '';
  let triggerDepth = 0;

  const flushWord = () => {
    if (!word) return;
    const upper = word.toUpperCase();
    const lead = cur.replace(/^\s*(?:(?:--[^\n]*\n)|\/\*[\s\S]*?\*\/|\s)+/g, '');
    const isTrigger = /^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(lead);
    if (isTrigger && upper === 'BEGIN') triggerDepth++;
    else if (triggerDepth > 0 && upper === 'CASE') triggerDepth++;
    else if (triggerDepth > 0 && upper === 'END') triggerDepth--;
    word = '';
  };

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (lineComment) {
      cur += ch;
      if (ch === '\n') lineComment = false;
      i++;
      continue;
    }
    if (blockDepth > 0) {
      if (ch === '/' && next === '*') {
        blockDepth++;
        cur += '/*';
        i += 2;
        continue;
      }
      if (ch === '*' && next === '/') {
        blockDepth--;
        cur += '*/';
        i += 2;
        continue;
      }
      cur += ch;
      i++;
      continue;
    }
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        cur += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      cur += ch;
      i++;
      continue;
    }
    if (single) {
      cur += ch;
      if (ch === "'") {
        if (next === "'") {
          cur += next;
          i += 2;
          continue;
        }
        single = false;
      }
      i++;
      continue;
    }
    if (double) {
      cur += ch;
      if (ch === '"') {
        if (next === '"') {
          cur += next;
          i += 2;
          continue;
        }
        double = false;
      }
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      lineComment = true;
      cur += '--';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockDepth = 1;
      cur += '/*';
      i += 2;
      continue;
    }
    if (ch === "'") {
      single = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      double = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (m) {
        dollarTag = m[0];
        cur += dollarTag;
        i += dollarTag.length;
        continue;
      }
    }
    if (/[A-Za-z0-9_]/.test(ch)) {
      word += ch;
      cur += ch;
      i++;
      continue;
    }
    if (word) flushWord();
    if (ch === ';') {
      if (triggerDepth > 0) {
        cur += ch;
      } else {
        const stmt = cur.trim();
        if (hasSqlContent(stmt)) out.push(stmt);
        cur = '';
      }
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (word) flushWord();
  const tail = cur.trim();
  if (hasSqlContent(tail)) out.push(tail);
  return out;
}

function hasSqlContent(stmt: string): boolean {
  return stmt
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .trim().length > 0;
}
