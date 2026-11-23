/**
 * Database abstraction layer.
 *
 * Two drivers share the same query interface:
 *  - postgres (production, docker compose)
 *  - sqlite   (development / tests; uses Node's built-in node:sqlite)
 *
 * SQL is written with `?` placeholders; the postgres driver rewrites them
 * to $1..$n so all queries are portable between the two.
 *
 * Timestamps are stored as ISO-8601 TEXT values produced by the application,
 * booleans as INTEGER 0/1 — keeping SQL identical across drivers.
 */
export interface Db {
  /** Dialect of the underlying engine ('postgres' | 'sqlite'). */
  dialect: 'postgres' | 'sqlite';
  /** Run a query and return all rows. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Run a query and return the first row, if any. */
  queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T | undefined>;
  /** Execute a statement (INSERT/UPDATE/DELETE/DDL). */
  execute(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  /** Run several statements in a transaction. */
  transaction<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  /** Check connectivity. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

export type { Db as DbConnection };

export function nowIso(): string {
  return new Date().toISOString();
}

/** Parse an ISO timestamp row value into epoch ms. */
export function tsMs(v: string | null | undefined): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/**
 * Build a null-safe equality predicate, portable across sqlite and postgres.
 *
 * `col = ?` fails for NULL values, while `col IS ?` is invalid in PostgreSQL
 * (only `IS NULL`/`IS NOT NULL`/`IS TRUE`/`IS DISTINCT FROM` are allowed). We
 * branch on the dialect:
 *
 *   - postgres: `col IS NOT DISTINCT FROM ?`  (null-safe equality, one param)
 *   - sqlite:   `col IS ?`                     (valid in SQLite, one param)
 *
 * Either form matches both NULL and non-NULL values and appends `value` once
 * to `params`. Use this instead of hand-writing `IS ?` so predicates stay
 * dialect-neutral. (The naive `col = ? OR (col IS NULL AND ? IS NULL)` breaks
 * on Postgres because the second placeholder is only used in `? IS NULL`, so
 * its type cannot be inferred.)
 */
export function nullSafeEq(
  dialect: 'postgres' | 'sqlite',
  col: string,
  value: unknown,
  params: unknown[],
): string {
  if (dialect === 'postgres') {
    params.push(value);
    return `${col} IS NOT DISTINCT FROM ?`;
  }
  params.push(value);
  return `${col} IS ?`;
}
