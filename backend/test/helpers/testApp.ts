import type { FastifyInstance } from 'fastify';
import { createSqliteDb } from '../../src/db/sqlite.js';
import { runMigrations } from '../../src/db/migrations.js';
import { createInMemoryBus, type EventBus } from '../../src/bus/eventBus.js';
import { buildContainer } from '../../src/container.js';
import { buildApp } from '../../src/app.js';
import type { Db } from '../../src/db/index.js';

export interface TestApp {
  app: FastifyInstance;
  db: Db;
  bus: EventBus;
  close(): Promise<void>;
}

export interface TestUser {
  username: string;
  password: string;
  role: 'admin' | 'operator' | 'viewer';
  accessToken: string;
  refreshToken: string;
}

/** Build a fully wired app against an in-memory SQLite database. */
export async function createTestApp(): Promise<TestApp> {
  const db = createSqliteDb(':memory:');
  await runMigrations(db, 'sqlite');
  const bus = createInMemoryBus();
  const ctx = await buildContainer(db, bus);
  const app = await buildApp({ db, bus, ctx });
  await app.ready();
  return {
    app,
    db,
    bus,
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
  const body = JSON.parse(login.body) as {
    accessToken: string;
    refreshToken: string;
  };
  return { username, password, role, accessToken: body.accessToken, refreshToken: body.refreshToken };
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
  const body = JSON.parse(login.body) as { accessToken: string; refreshToken: string };
  return { username: 'admin', password: 'admin-test-password', role: 'admin', accessToken: body.accessToken, refreshToken: body.refreshToken };
}
