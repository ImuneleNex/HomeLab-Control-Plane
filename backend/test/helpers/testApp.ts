import type { FastifyInstance } from 'fastify';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { createPostgresDb } from '../../src/db/postgres.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus, type EventBus } from '../../src/bus/eventBus.js';
import { buildContainer } from '../../src/container.js';
import { buildApp } from '../../src/app.js';
import type { Db } from '../../src/db/index.js';

export interface TestApp {
  app: FastifyInstance;
  db: Db;
  bus: EventBus;
  driver: 'postgres' | 'sqlite';
  close(): Promise<void>;
}

export interface TestUser {
  username: string;
  password: string;
  role: 'admin' | 'operator' | 'viewer';
  accessToken: string;
  refreshToken: string;
}

/** Extract the refresh token from a login/register response's Set-Cookie. */
export function refreshCookieFrom(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const values = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  for (const value of values) {
    const m = /(?:^|,\s*)hlp_refresh=([^;]*)/.exec(value);
    if (m && m[1]) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
  }
  throw new Error('no hlp_refresh cookie in response');
}

export function refreshCookieHeader(token: string): string {
  return `hlp_refresh=${encodeURIComponent(token)}`;
}

/**
 * Build a fully wired app against Postgres when DATABASE_URL is set
 * (CI), otherwise an in-memory SQLite database. The Postgres schema is
 * dropped before the migrations run, so every suite starts from a clean
 * state just like SQLite.
 */
export async function createTestApp(): Promise<TestApp> {
  const url = process.env.DATABASE_URL;
  const driver = url ? 'postgres' : 'sqlite';
  const db: Db = url ? createPostgresDb(url, 10) : createSqliteDb(':memory:');
  if (driver === 'postgres') {
    // Drop everything (schema_migrations, tables, indexes) so migrations run
    // from scratch on every CI job. `CASCADE` removes dependent objects too.
    await db.execute('DROP SCHEMA IF EXISTS public CASCADE');
    await db.execute('CREATE SCHEMA public');
  }
  await runMigrations(db, driver);
  const bus = createInMemoryBus();
  const ctx = await buildContainer(db, bus);
  const app = await buildApp({ db, bus, ctx });
  await app.ready();
  return {
    app,
    db,
    bus,
    driver,
    async close() {
      await ctx.stop();
      await app.close();
      await db.close();
    },
  };
}

/** Register + login a user, returning tokens. */
export async function registerUser(
  app: FastifyInstance,
  username: string,
  role: 'admin' | 'operator' | 'viewer' = 'viewer',
): Promise<TestUser> {
  const password = `Passw0rd!${username}`;
  const register = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { username, password, email: `${username}@example.com` },
  });
  if (register.statusCode !== 201) {
    throw new Error(`register failed: ${register.statusCode} ${register.body}`);
  }
  // promote to role directly via the DB — avoids extra admin logins, which
  // would trip the per-IP login rate limit in suites that create several users
  if (role !== 'viewer') {
    const registered = JSON.parse(register.body) as { user: { id: number } };
    await app.db.execute('UPDATE users SET role = ? WHERE id = ?', [role, registered.user.id]);
  }
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password },
  });
  if (login.statusCode !== 200) {
    throw new Error(`login failed for ${username}: ${login.statusCode} ${login.body}`);
  }
  const body = JSON.parse(login.body) as { accessToken: string };
  return {
    username,
    password,
    role,
    accessToken: body.accessToken,
    refreshToken: refreshCookieFrom(login),
  };
}

/**
 * P2.18: ensure a managed_hosts row with the given id exists. Since migration
 * 006, metrics/storage rows are FK'd to managed_hosts — suites that ingest
 * samples for a hardcoded host id must seed the parent row first.
 */
export async function ensureManagedHost(db: Db, id = 1): Promise<void> {
  const existing = await db.queryOne<{ id: number }>('SELECT id FROM managed_hosts WHERE id = ?', [id]);
  if (existing) return;
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO managed_hosts (id, name, address, host_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    [id, `test-host-${id}`, '127.0.0.1', 'agent', now, now],
  );
}

/** Login as the seeded admin account (created lazily). */
export async function loginAsAdmin(app: FastifyInstance): Promise<TestUser> {
  const { ensureAdminUser } = await import('../../src/modules/auth/auth.service.js');
  await ensureAdminUser(app.db);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'admin-test-password' },
  });
  if (login.statusCode !== 200) {
    throw new Error(`admin login failed: ${login.statusCode} ${login.body}`);
  }
  const body = JSON.parse(login.body) as { accessToken: string };
  return {
    username: 'admin',
    password: 'admin-test-password',
    role: 'admin',
    accessToken: body.accessToken,
    refreshToken: refreshCookieFrom(login),
  };
}
