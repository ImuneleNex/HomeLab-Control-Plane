import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword } from '../../security/password.js';
import { auditRequest, authUser } from '../../plugins/auth.js';
import { isRole } from '../../security/rbac.js';
import { invalidateUserSession } from '../../security/userSession.js';

const createUserSchema = z.object({
  username: z.string().min(3).max(64).regex(/^[a-zA-Z0-9_.-]+$/),
  email: z.string().email().max(254).optional().or(z.literal('')),
  password: z.string().min(8).max(256),
  role: z.enum(['admin', 'operator', 'viewer']).default('viewer'),
  isActive: z.boolean().default(true),
});

const updateUserSchema = z.object({
  email: z.string().email().max(254).optional().or(z.literal('')),
  password: z.string().min(8).max(256).optional(),
  role: z.enum(['admin', 'operator', 'viewer']).optional(),
  isActive: z.boolean().optional(),
});

export async function userRoutes(app: FastifyInstance): Promise<void> {
  const pre = { preHandler: app.requirePerm('users:manage') };

  app.get('/api/users', pre, async (request, reply) => {
    const rows = await app.db.query<{
      id: number;
      username: string;
      email: string;
      role: string;
      is_active: number;
      last_login_at: string | null;
      created_at: string;
    }>('SELECT id, username, email, role, is_active, last_login_at, created_at FROM users ORDER BY id');
    return reply.send({
      users: rows.map((r) => ({
        id: Number(r.id),
        username: r.username,
        email: r.email,
        role: r.role,
        isActive: Boolean(r.is_active),
        lastLoginAt: r.last_login_at,
        createdAt: r.created_at,
      })),
    });
  });

  app.post('/api/users', pre, async (request, reply) => {
    const body = createUserSchema.parse(request.body);
    const existing = await app.db.queryOne<{ id: number }>(
      'SELECT id FROM users WHERE username = ?',
      [body.username],
    );
    if (existing) {
      return reply.code(409).send({ error: 'username already taken' });
    }
    const now = new Date().toISOString();
    const rows = await app.db.query<{ id: number }>(
      `INSERT INTO users (username, email, password_hash, role, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      [body.username, body.email ?? '', hashPassword(body.password), body.role, body.isActive ? 1 : 0, now, now],
    );
    const id = Number(rows[0]?.id);
    await auditRequest(app, request, 'users.create', 'user', id, {
      username: body.username,
      role: body.role,
    });
    return reply.code(201).send({ id });
  });

  app.put('/api/users/:id', pre, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const body = updateUserSchema.parse(request.body);
    const current = await app.db.queryOne<{ id: number; role: string }>(
      'SELECT id, role FROM users WHERE id = ?',
      [params.id],
    );
    if (!current) return reply.code(404).send({ error: 'user not found' });

    // Prevent the last admin from being demoted/deactivated (lockout protection).
    // Applied to self-edits too (an admin demoting themselves is the classic
    // lockout path), and only when the update *actually* changes the role away
    // from admin or deactivates the account (P2.2 email-only edits stay fine).
    const demotes = body.role !== undefined && body.role !== 'admin';
    const deactivates = body.isActive === false;
    if (current.role === 'admin' && (demotes || deactivates)) {
      const admins = await app.db.query<{ id: number }>(
        "SELECT id FROM users WHERE role = 'admin' AND is_active = 1",
      );
      if (admins.length <= 1) {
        return reply.code(409).send({ error: 'cannot demote the last active admin' });
      }
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    if (body.email !== undefined) {
      sets.push('email = ?');
      values.push(body.email);
    }
    if (body.role !== undefined) {
      sets.push('role = ?');
      values.push(body.role);
    }
    if (body.isActive !== undefined) {
      sets.push('is_active = ?');
      values.push(body.isActive ? 1 : 0);
    }
    if (body.isActive === false) {
      // Bump the epoch as well: otherwise a deactivated user's still-valid
      // access token would work again if the account is later reactivated.
      sets.push('token_epoch = token_epoch + 1');
    }
    if (body.password) {
      sets.push('password_hash = ?');
      values.push(hashPassword(body.password));
      // Invalidate outstanding access tokens immediately (epoch check)…
      sets.push('token_epoch = token_epoch + 1');
    }
    if (sets.length === 0) return reply.send({ ok: true });
    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    values.push(params.id);
    const revokeTokens = Boolean(body.password) || body.isActive === false;
    await app.db.transaction(async (tx) => {
      await tx.execute(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, values);
      // …and revoke all refresh tokens on password change / deactivation so
      // the target cannot mint a new access token from an old session.
      if (revokeTokens) {
        await tx.execute('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?', [params.id]);
      }
    });
    // Drop the cached session so a role change / deactivation / password
    // rotation takes effect on the target's NEXT request — the session cache
    // (30 s TTL) would otherwise keep the old role or is_active flag alive
    // (P1.3 promises deactivation is immediate).
    invalidateUserSession(app.db, params.id);
    const auditDetails = { ...body } as Record<string, unknown>;
    if (auditDetails.password !== undefined) auditDetails.password = '[redacted]';
    await auditRequest(app, request, 'users.update', 'user', params.id, auditDetails);
    return reply.send({ ok: true });
  });

  app.delete('/api/users/:id', pre, async (request, reply) => {
    const params = z.object({ id: z.coerce.number().int() }).parse(request.params);
    const me = authUser(request);
    if (params.id === me.id) {
      return reply.code(409).send({ error: 'cannot delete your own account' });
    }
    const rows = await app.db.execute('DELETE FROM users WHERE id = ?', [params.id]);
    if (rows.changes === 0) return reply.code(404).send({ error: 'user not found' });
    // The deleted user's cached session must die with the row — otherwise
    // their outstanding access tokens keep working until the 30 s cache TTL.
    invalidateUserSession(app.db, params.id);
    await auditRequest(app, request, 'users.delete', 'user', params.id);
    return reply.send({ ok: true });
  });
}
