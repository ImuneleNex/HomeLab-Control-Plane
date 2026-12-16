export type Role = 'admin' | 'operator' | 'viewer';

/**
 * RBAC permission model.
 *
 *  admin    — full control: user management, secrets, destructive ops, audit
 *  operator — day-to-day operations: manage devices, docker containers,
 *             automations, alert channels
 *  viewer   — read-only
 */
export const PERMISSIONS = {
  // P2.15: `auth:login` removed — login is a public route and was never gated.
  'devices:read': ['admin', 'operator', 'viewer'],
  'devices:write': ['admin', 'operator'],
  'devices:delete': ['admin', 'operator'],
  'discovery:run': ['admin', 'operator'],
  'topology:read': ['admin', 'operator', 'viewer'],
  'topology:write': ['admin', 'operator'],
  'docker:read': ['admin', 'operator', 'viewer'],
  'docker:control': ['admin', 'operator'],
  'docker:hosts:manage': ['admin'],
  'monitoring:read': ['admin', 'operator', 'viewer'],
  'monitoring:manage': ['admin', 'operator'],
  'monitoring:token:rotate': ['admin'],
  'storage:read': ['admin', 'operator', 'viewer'],
  'alerts:read': ['admin', 'operator', 'viewer'],
  'alerts:manage': ['admin', 'operator'],
  'alerts:ack': ['admin', 'operator', 'viewer'],
  'automation:read': ['admin', 'operator', 'viewer'],
  'automation:manage': ['admin', 'operator'],
  'events:read': ['admin', 'operator', 'viewer'],
  'audit:read': ['admin'],
  'users:manage': ['admin'],
  // P2.15: `system:manage` removed — no route ever requested it; system
  // endpoints are all read-only behind `system:read`.
  'system:read': ['admin', 'operator', 'viewer'],
} as const;

export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role | undefined, permission: Permission): boolean {
  if (!role) return false;
  const allowed = PERMISSIONS[permission] as readonly Role[];
  return allowed.includes(role);
}

export function requirePermission(role: Role | undefined, permission: Permission): void {
  if (!hasPermission(role, permission)) {
    const err = new Error(`Forbidden: requires ${permission}`) as Error & {
      statusCode?: number;
      code?: string;
    };
    err.statusCode = 403;
    err.code = 'FORBIDDEN';
    throw err;
  }
}

export function isRole(value: string): value is Role {
  return value === 'admin' || value === 'operator' || value === 'viewer';
}
