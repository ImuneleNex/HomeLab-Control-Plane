import type { Db } from '../db/index.js';

/**
 * Session-user cache (P1.3).
 *
 * Every authenticated request re-validates the JWT's subject against the
 * database (role, `is_active`, `token_epoch`). To keep this from hammering
 * the DB, users are cached for a short window (30 s). `invalidateUserSession`
 * drops a user immediately — called on logout, which also bumps `token_epoch`
 * so outstanding access tokens become invalid.
 *
 * The cache is keyed per `Db` instance (WeakMap), so parallel test suites
 * with their own in-memory databases never contaminate each other.
 */

export interface SessionUser {
  id: number;
  username: string;
  role: string;
  isActive: boolean;
  epoch: number;
}

const TTL_MS = 30_000;
const cache = new WeakMap<Db, Map<number, { user: SessionUser; fetchedAt: number }>>();

export async function loadSessionUser(db: Db, userId: number): Promise<SessionUser | undefined> {
  let byId = cache.get(db);
  if (!byId) {
    byId = new Map();
    cache.set(db, byId);
  }
  const hit = byId.get(userId);
  if (hit && Date.now() - hit.fetchedAt < TTL_MS) return hit.user;

  const row = await db.queryOne<{
    id: number;
    username: string;
    role: string;
    is_active: number;
    token_epoch: number;
  }>('SELECT id, username, role, is_active, token_epoch FROM users WHERE id = ?', [userId]);
  if (!row) {
    byId.delete(userId);
    return undefined;
  }
  const user: SessionUser = {
    id: Number(row.id),
    username: String(row.username),
    role: String(row.role),
    isActive: Boolean(row.is_active),
    epoch: Number(row.token_epoch),
  };
  byId.set(userId, { user, fetchedAt: Date.now() });
  return user;
}

export function invalidateUserSession(db: Db, userId: number): void {
  cache.get(db)?.delete(userId);
}
