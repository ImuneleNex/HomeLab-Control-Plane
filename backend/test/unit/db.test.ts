import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { createPostgresDb, toPgSql } from '../../src/db/postgres.js';
import type { Db } from '../../src/db/index.js';

/**
 * Dialect under test: Postgres when DATABASE_URL is set (CI), else SQLite —
 * same convention as migrations.test.ts. Both dialects must accept nested
 * transaction calls (P2.27): Postgres already passed them through; SQLite
 * used to throw "cannot start a transaction within a transaction".
 */
const url = process.env.DATABASE_URL;

async function freshDb(): Promise<Db> {
  if (url) {
    const db = createPostgresDb(url, 10);
    await db.execute('DROP SCHEMA IF EXISTS public CASCADE');
    await db.execute('CREATE SCHEMA public');
    return db;
  }
  return createSqliteDb(':memory:');
}

describe(`nested transactions (${url ? 'postgres' : 'sqlite'})`, () => {
  let db: Db;

  beforeAll(async () => {
    db = await freshDb();
    // SQLite's INTEGER PRIMARY KEY auto-assigns; Postgres needs BIGSERIAL.
    const ddl = url
      ? 'CREATE TABLE IF NOT EXISTS tx_items (id BIGSERIAL PRIMARY KEY, tag TEXT NOT NULL)'
      : 'CREATE TABLE IF NOT EXISTS tx_items (id INTEGER PRIMARY KEY, tag TEXT NOT NULL)';
    await db.execute(ddl);
  });

  afterAll(async () => {
    await db.close();
  });

  it('commits work from both the outer and the nested transaction (P2.27)', async () => {
    await db.execute('DELETE FROM tx_items');
    await db.transaction(async (tx) => {
      await tx.execute('INSERT INTO tx_items (tag) VALUES (?)', ['outer']);
      await tx.transaction(async (tx2) => {
        await tx2.execute('INSERT INTO tx_items (tag) VALUES (?)', ['inner']);
      });
    });
    const rows = await db.query<{ tag: string }>('SELECT tag FROM tx_items ORDER BY id');
    expect(rows.map((r) => r.tag)).toEqual(['outer', 'inner']);
  });

  it('rolls back the whole transaction when a nested one throws (P2.27)', async () => {
    await db.execute('DELETE FROM tx_items');
    await expect(
      db.transaction(async (tx) => {
        await tx.execute('INSERT INTO tx_items (tag) VALUES (?)', ['outer']);
        await tx.transaction(async (tx2) => {
          await tx2.execute('INSERT INTO tx_items (tag) VALUES (?)', ['inner']);
          throw new Error('nested failure');
        });
      }),
    ).rejects.toThrow('nested failure');
    const rows = await db.query<{ tag: string }>('SELECT tag FROM tx_items');
    expect(rows).toEqual([]);
  });

  it('keeps the connection usable after a rolled-back nested transaction (P2.27)', async () => {
    await db.transaction(async (tx) => {
      await tx.execute('INSERT INTO tx_items (tag) VALUES (?)', ['after-failure']);
    });
    const rows = await db.query<{ tag: string }>('SELECT tag FROM tx_items');
    expect(rows.map((r) => r.tag)).toContain('after-failure');
  });

  it('ping resolves instead of dropping an unhandled rejection (P2.28)', async () => {
    await expect(db.ping()).resolves.toBeUndefined();
  });
});

describe('toPgSql placeholder rewriting (P2.29)', () => {
  it('rewrites ? placeholders to $1..$n in order', () => {
    expect(toPgSql('SELECT * FROM t WHERE a = ? AND b = ?')).toBe(
      'SELECT * FROM t WHERE a = $1 AND b = $2',
    );
  });

  it('leaves ? inside string literals untouched', () => {
    expect(toPgSql("SELECT * FROM t WHERE url = 'http://x/?q=1' AND a = ?")).toBe(
      "SELECT * FROM t WHERE url = 'http://x/?q=1' AND a = $1",
    );
  });

  it('handles doubled-quote escapes inside literals', () => {
    expect(toPgSql("SELECT 'it''s ?' AS s, ? AS p")).toBe(
      "SELECT 'it''s ?' AS s, $1 AS p",
    );
  });

  it('rewrites placeholders after a literal too', () => {
    expect(toPgSql("SELECT 'a?b', ?")).toBe("SELECT 'a?b', $1");
  });
});
