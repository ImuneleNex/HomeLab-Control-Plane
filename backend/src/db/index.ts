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
