import { randomBytes } from 'node:crypto';
import type { Db } from '../../db/index.js';
import { nowIso } from '../../db/index.js';
import { hashPassword, verifyPassword, hashToken } from '../../security/password.js';
import { signAccessToken } from '../../security/jwt.js';
import { invalidateUserSession } from '../../security/userSession.js';
import { isRole, type Role } from '../../security/rbac.js';
import { getConfig } from '../../config.js';
import { logger } from '../../logger.js';

export interface PublicUser {
  id: number;
  username: string;
  email: string;
  role: Role;
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  user: PublicUser;
}

const REFRESH_BYTES = 32;

export class AuthService {
  constructor(private db: Db) {}

  async register(
    username: string,
    password: string,
    email: string,
    opts: { role?: Role } = {},
  ): Promise<AuthResult> {
    const cfg = getConfig();
    if (!cfg.ALLOW_REGISTRATION && opts.role !== 'admin') {
      const err = new Error('Registration is disabled') as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = 'REGISTRATION_DISABLED';
      throw err;
    }
    const existing = await this.db.queryOne<{ id: number }>(
      'SELECT id FROM users WHERE username = ?',
      [username],
    );
    if (existing) {
      const err = new Error('Username already taken') as Error & { statusCode?: number; code?: string };
      err.statusCode = 409;
      err.code = 'USERNAME_TAKEN';
      throw err;
    }
    const role = opts.role && isRole(opts.role) ? opts.role : 'viewer';
    const createdAt = nowIso();
    const rows = await this.db.query<{ id: number }>(
      `INSERT INTO users (username, email, password_hash, role, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?) RETURNING id`,
      [username, email, hashPassword(password), role, createdAt, createdAt],
    );
    const id = Number(rows[0]?.id);
    logger.info({ userId: id, username }, 'user registered');
    return this.issueTokens(id, username, role);
  }

  async login(username: string, password: string, meta: { ip: string; userAgent: string }): Promise<AuthResult> {
    const user = await this.db.queryOne<{
      id: number;
      username: string;
      email: string;
      password_hash: string;
      role: string;
      is_active: number;
      last_login_at: string | null;
      created_at: string;
    }>('SELECT id, username, email, password_hash, role, is_active, last_login_at, created_at FROM users WHERE username = ?', [
      username,
    ]);
    if (!user || !verifyPassword(password, user.password_hash)) {
      const err = new Error('Invalid credentials') as Error & { statusCode?: number; code?: string };
      err.statusCode = 401;
      err.code = 'INVALID_CREDENTIALS';
      throw err;
    }
    if (!user.is_active) {
      const err = new Error('Account is disabled') as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = 'ACCOUNT_DISABLED';
      throw err;
    }
    await this.db.execute('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [
      nowIso(),
      nowIso(),
      user.id,
    ]);
    logger.info({ userId: user.id, username }, 'login');
    return this.issueTokens(user.id, user.username, user.role as Role);
  }

  async refresh(rawToken: string, meta: { ip: string; userAgent: string }): Promise<AuthResult> {
    const tokenHash = hashToken(rawToken);
    const row = await this.db.queryOne<{
      id: number;
      user_id: number;
      expires_at: string;
      revoked: number;
      username: string;
      role: string;
      is_active: number;
    }>(
      `SELECT rt.id, rt.user_id, rt.expires_at, rt.revoked, u.username, u.role, u.is_active
       FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id
       WHERE rt.token_hash = ?`,
      [tokenHash],
    );
    if (!row || row.revoked || Date.parse(row.expires_at) < Date.now() || !row.is_active) {
      const err = new Error('Invalid or expired refresh token') as Error & {
        statusCode?: number;
        code?: string;
      };
      err.statusCode = 401;
      err.code = 'INVALID_REFRESH_TOKEN';
      throw err;
    }
    // Rotation: revoke this token and issue a new one (prevents replay).
    const newRefresh = randomBytes(REFRESH_BYTES).toString('base64url');
    const cfg = getConfig();
    await this.db.transaction(async (tx) => {
      await tx.execute('UPDATE refresh_tokens SET revoked = 1 WHERE id = ?', [row.id]);
      const next = await tx.query<{ id: number }>(
        `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, created_at, created_ip, user_agent)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        [
          row.user_id,
          hashToken(newRefresh),
          new Date(Date.now() + cfg.JWT_REFRESH_TTL * 1000).toISOString(),
          nowIso(),
          meta.ip,
          meta.userAgent,
        ],
      );
      await tx.execute('UPDATE refresh_tokens SET replaced_by_token_id = ? WHERE id = ?', [
        next[0]?.id,
        row.id,
      ]);
    });
    const user = await this.getUser(row.user_id);
    const epoch = await this.tokenEpoch(row.user_id);
    return {
      accessToken: signAccessToken({ id: row.user_id, username: row.username, role: row.role as Role, epoch }),
      refreshToken: newRefresh,
      user: user!,
    };
  }

  async logout(rawToken: string): Promise<void> {
    const tokenHash = hashToken(rawToken);
    const row = await this.db.queryOne<{ user_id: number }>(
      'SELECT user_id FROM refresh_tokens WHERE token_hash = ?',
      [tokenHash],
    );
    await this.db.execute('UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = ?', [tokenHash]);
    // Bumping token_epoch invalidates every outstanding access token (P1.3).
    if (row) {
      await this.db.execute('UPDATE users SET token_epoch = token_epoch + 1 WHERE id = ?', [row.user_id]);
      invalidateUserSession(this.db, Number(row.user_id));
    }
  }

  async getUser(id: number): Promise<PublicUser | undefined> {
    const row = await this.db.queryOne<{
      id: number;
      username: string;
      email: string;
      role: string;
      is_active: number;
      last_login_at: string | null;
      created_at: string;
    }>('SELECT id, username, email, role, is_active, last_login_at, created_at FROM users WHERE id = ?', [
      id,
    ]);
    if (!row) return undefined;
    return this.toPublic(row);
  }

  private async issueTokens(userId: number, username: string, role: Role): Promise<AuthResult> {
    const cfg = getConfig();
    const epoch = await this.tokenEpoch(userId);
    const accessToken = signAccessToken({ id: userId, username, role, epoch });
    const refresh = randomBytes(REFRESH_BYTES).toString('base64url');
    await this.db.execute(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, created_at, created_ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        userId,
        hashToken(refresh),
        new Date(Date.now() + cfg.JWT_REFRESH_TTL * 1000).toISOString(),
        nowIso(),
        '',
        '',
      ],
    );
    const user = await this.getUser(userId);
    return { accessToken, refreshToken: refresh, user: user! };
  }

  private async tokenEpoch(userId: number): Promise<number> {
    const row = await this.db.queryOne<{ token_epoch: number }>(
      'SELECT token_epoch FROM users WHERE id = ?',
      [userId],
    );
    return Number(row?.token_epoch ?? 0);
  }

  private toPublic(row: {
    id: number;
    username: string;
    email: string;
    role: string;
    is_active: number;
    last_login_at: string | null;
    created_at: string;
  }): PublicUser {
    return {
      id: Number(row.id),
      username: row.username,
      email: row.email,
      role: row.role as Role,
      isActive: Boolean(row.is_active),
      lastLoginAt: row.last_login_at,
      createdAt: row.created_at,
    };
  }
}

export async function ensureAdminUser(db: Db): Promise<{ username: string; password: string }> {
  const cfg = getConfig();
  const existing = await db.queryOne<{ id: number }>(
    'SELECT id FROM users WHERE username = ?',
    [cfg.ADMIN_USERNAME],
  );
  if (existing) {
    logger.debug('admin user already exists');
    return { username: cfg.ADMIN_USERNAME, password: '' };
  }
  await db.execute(
    `INSERT INTO users (username, email, password_hash, role, is_active, created_at, updated_at)
     VALUES (?, '', ?, 'admin', 1, ?, ?)`,
    [cfg.ADMIN_USERNAME, hashPassword(cfg.ADMIN_PASSWORD), nowIso(), nowIso()],
  );
  logger.info({ username: cfg.ADMIN_USERNAME }, 'created default admin user');
  return { username: cfg.ADMIN_USERNAME, password: cfg.ADMIN_PASSWORD };
}
