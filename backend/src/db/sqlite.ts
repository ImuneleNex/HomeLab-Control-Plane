import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Db } from './index.js';

export interface SqliteOptions {
  /** ':memory:' or a file path. */
  location: string;
}

/**
 * SQLite driver built on Node's built-in `node:sqlite` — zero native deps.
 * Synchronous engine, wrapped in async API for interface parity.
 */
export class SqliteDb implements Db {
  readonly dialect = 'sqlite' as const;
  private conn: DatabaseSync;

  constructor(private opts: SqliteOptions) {
    if (opts.location !== ':memory:') {
      mkdirSync(dirname(opts.location), { recursive: true });
    }
    this.conn = new DatabaseSync(opts.location);
    this.conn.exec('PRAGMA journal_mode = WAL;');
    this.conn.exec('PRAGMA foreign_keys = ON;');
    this.conn.exec('PRAGMA busy_timeout = 5000;');
  }

  query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const stmt = this.prepare(sql);
    const rows = stmt.all(...(params as never[])) as T[];
    // No explicit finalize: Node 22.5+ releases statements on GC, and
    // Node 24 removed StatementSync#finalize entirely.
    return Promise.resolve(rows);
  }

  async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const rows = await this.query<T>(sql, params);
    return rows[0];
  }

  async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const stmt = this.prepare(sql);
    const result = stmt.run(...(params as never[]));
    return { changes: Number(result.changes ?? 0) };
  }

  /** node:sqlite statements; typed loosely to avoid friction with @types/node. */
  private prepare(sql: string): {
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): { changes: bigint | number | null };
  } {
    return this.conn.prepare(sql) as unknown as {
      all(...args: unknown[]): unknown[];
      run(...args: unknown[]): { changes: bigint | number | null };
    };
  }

  /** P2.27: nesting depth — 0 = no transaction active. */
  private txDepth = 0;

  async transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    // P2.27: nested transactions. The Postgres wrapper treated nested calls as
    // passthrough (same outer tx); SQLite used to throw "cannot start a
    // transaction within a transaction". Now the outermost call opens a BEGIN
    // and nested calls open SAVEPOINTs, so both dialects accept nesting. An
    // inner failure rolls back to its savepoint and rethrows; an uncaught
    // failure still aborts the whole transaction — the same end state as
    // Postgres, which has no savepoints.
    if (this.txDepth === 0) {
      this.conn.exec('BEGIN');
      this.txDepth = 1;
      try {
        const result = await fn(this);
        this.conn.exec('COMMIT');
        this.txDepth = 0;
        return result;
      } catch (err) {
        this.conn.exec('ROLLBACK');
        this.txDepth = 0;
        throw err;
      }
    }
    const sp = `sp_${this.txDepth}`;
    this.conn.exec(`SAVEPOINT ${sp}`);
    this.txDepth += 1;
    try {
      const result = await fn(this);
      this.conn.exec(`RELEASE ${sp}`);
      this.txDepth -= 1;
      return result;
    } catch (err) {
      // ROLLBACK TO keeps the savepoint defined, so RELEASE still works.
      this.conn.exec(`ROLLBACK TO ${sp}`);
      this.conn.exec(`RELEASE ${sp}`);
      this.txDepth -= 1;
      throw err;
    }
  }

  async ping(): Promise<void> {
    // P2.28: the missing await made a failure an unhandled rejection.
    await this.queryOne('SELECT 1 AS ok');
  }

  async close(): Promise<void> {
    this.conn.close();
  }
}

export function createSqliteDb(location: string): SqliteDb {
  return new SqliteDb({ location });
}
