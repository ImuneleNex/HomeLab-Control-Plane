import pg from 'pg';
import type { Db } from './index.js';

const { Pool } = pg;

/**
 * Rewrite `?` placeholders to `$1..$n` for PostgreSQL.
 *
 * P2.29: a naive `replace(/\?/g, …)` also rewrote `?` characters inside
 * single-quoted string literals (e.g. a URL containing `?`) and broke the
 * query. The rewrite now scans char-by-char and skips literals, including
 * SQL's doubled-quote escape (`''` inside a literal).
 */
export function toPgSql(sql: string): string {
  let i = 0;
  let out = '';
  let inString = false;
  for (let j = 0; j < sql.length; j++) {
    const ch = sql[j]!;
    if (inString) {
      out += ch;
      if (ch === "'") {
        if (sql[j + 1] === "'") {
          // Escaped quote inside the literal — consume the second quote too.
          out += sql[j + 1]!;
          j++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '?') {
      out += `$${++i}`;
      continue;
    }
    out += ch;
  }
  return out;
}

export interface PostgresOptions {
  url: string;
  max: number;
}

export class PostgresDb implements Db {
  readonly dialect = 'postgres' as const;
  private pool: pg.Pool;

  constructor(opts: PostgresOptions) {
    this.pool = new Pool({ connectionString: opts.url, max: opts.max });
  }

  private async withClient<T>(
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query(toPgSql(sql), params);
    return res.rows as T[];
  }

  async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const res = await this.pool.query(toPgSql(sql), params);
    return res.rows[0] as T | undefined;
  }

  async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const res = await this.pool.query(toPgSql(sql), params);
    return { changes: res.rowCount ?? 0 };
  }

  async transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.withClient(async (client) => {
      await client.query('BEGIN');
      try {
        const txDb = this.withTxDb(client);
        const result = await fn(txDb);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
  }

  private withTxDb(client: pg.PoolClient): Db {
    const self = this;
    return {
      dialect: 'postgres' as const,
      async query<T>(sql: string, params: unknown[] = []) {
        const res = await client.query(toPgSql(sql), params);
        return res.rows as T[];
      },
      async queryOne<T>(sql: string, params: unknown[] = []) {
        const res = await client.query(toPgSql(sql), params);
        return res.rows[0] as T | undefined;
      },
      async execute(sql: string, params: unknown[] = []) {
        const res = await client.query(toPgSql(sql), params);
        return { changes: res.rowCount ?? 0 };
      },
      async transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
        return fn(self.withTxDb(client));
      },
      async ping() {
        await client.query('SELECT 1');
      },
      async close() {
        /* released by outer transaction */
      },
    };
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export function createPostgresDb(url: string, max = 10): PostgresDb {
  return new PostgresDb({ url, max });
}
