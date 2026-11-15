import { getConfig } from '../config.js';
import type { Db } from './index.js';
import { createPostgresDb } from './postgres.js';
import { createSqliteDb } from './sqlite.js';
import { runMigrations, type Driver } from './migrations.js';

export interface DbHandle {
  db: Db;
  driver: Driver;
  close(): Promise<void>;
}

export async function createDb(): Promise<DbHandle> {
  const cfg = getConfig();
  const driver: Driver = cfg.DB_DRIVER;
  if (driver === 'postgres') {
    const db = createPostgresDb(cfg.DATABASE_URL, cfg.DB_MAX_POOL);
    await runMigrations(db, driver);
    return { db, driver, close: () => db.close() };
  }
  const db = createSqliteDb(cfg.SQLITE_PATH);
  await runMigrations(db, driver);
  return { db, driver, close: () => db.close() };
}
