import { describe, expect, it } from 'vitest';
import { encryptSecret, decryptSecret, encryptJson, decryptJson } from '../../src/security/encryption.js';
import { isBlockedTarget, assertSafeUrl, assertSafeUrlShape } from '../../src/security/ssrf.js';
import { hasPermission, PERMISSIONS } from '../../src/security/rbac.js';
import { signAccessToken, verifyAccessToken } from '../../src/security/jwt.js';

describe('AES-256-GCM secrets', () => {
  it('round-trips secrets', () => {
    const enc = encryptSecret('super-secret-tls-key');
    expect(enc).not.toContain('super-secret-tls-key');
    expect(decryptSecret(enc)).toBe('super-secret-tls-key');
  });

  it('produces unique ciphertexts', () => {
    expect(encryptSecret('same')).not.toBe(encryptSecret('same'));
  });

  it('round-trips JSON payloads', () => {
    const obj = { botToken: '123:ABC', chatId: '-100' };
    const enc = encryptJson(obj);
    expect(decryptJson<typeof obj>(enc)).toEqual(obj);
    expect(decryptJson<unknown>('')).toBeNull();
    expect(decryptJson<unknown>('garbage')).toBeNull();
  });
});

describe('SSRF guard', () => {
  it('blocks metadata and loopback', () => {
    expect(isBlockedTarget('169.254.169.254').blocked).toBe(true);
    expect(isBlockedTarget('127.0.0.1').blocked).toBe(true);
    expect(isBlockedTarget('localhost').blocked).toBe(true);
    expect(isBlockedTarget('::1').blocked).toBe(true);
    expect(isBlockedTarget('metadata.google.internal').blocked).toBe(true);
  });

  it('blocks link-local and multicast', () => {
    expect(isBlockedTarget('169.254.1.1').blocked).toBe(true);
    expect(isBlockedTarget('224.0.0.1').blocked).toBe(true);
    expect(isBlockedTarget('fe80::1').blocked).toBe(true);
  });

  it('allows private homelab ranges', () => {
    expect(isBlockedTarget('192.168.1.10').blocked).toBe(false);
    expect(isBlockedTarget('10.0.0.5').blocked).toBe(false);
    expect(isBlockedTarget('172.16.0.1').blocked).toBe(false);
  });

  it('validates URLs', async () => {
    expect((await assertSafeUrl('http://192.168.1.10:9100/metrics')).ok).toBe(true);
    expect((await assertSafeUrl('http://169.254.169.254/latest')).ok).toBe(false);
    expect((await assertSafeUrl('ftp://example.com')).ok).toBe(false);
    expect((await assertSafeUrl('not-a-url')).ok).toBe(false);
  });

  // Regression: getaddrinfo/inet_aton accepts decimal, short, octal and hex
  // spellings of IPv4 (2130706433 = 127.0.0.1) — plain string comparisons
  // used to wave them through as "hostnames".
  it('blocks inet_aton-style loopback and metadata spellings', () => {
    expect(isBlockedTarget('2130706433').blocked).toBe(true); // 127.0.0.1
    expect(isBlockedTarget('0x7f000001').blocked).toBe(true); // 127.0.0.1
    expect(isBlockedTarget('0x7f.0.0.1').blocked).toBe(true); // 127.0.0.1
    expect(isBlockedTarget('127.1').blocked).toBe(true); // 127.0.0.1
    expect(isBlockedTarget('0177.0.0.1').blocked).toBe(true); // 127.0.0.1 (octal)
    expect(isBlockedTarget('2852039166').blocked).toBe(true); // 169.254.169.254
    expect(isBlockedTarget('169.254.169.254.nip.io').blocked).toBe(false); // ordinary hostname
  });

  it('blocks IPv4-mapped IPv6 loopback and metadata', () => {
    expect(isBlockedTarget('::ffff:127.0.0.1').blocked).toBe(true);
    expect(isBlockedTarget('[::ffff:127.0.0.1]').blocked).toBe(true);
    expect(isBlockedTarget('::ffff:169.254.169.254').blocked).toBe(true);
    expect(isBlockedTarget('::ffff:7f00:1').blocked).toBe(true); // hex-mapped loopback
    expect(isBlockedTarget('::ffff:a9fe:a9fe').blocked).toBe(true); // hex-mapped metadata
  });

  it('blocks localhost name variants and IPv6 multicast', () => {
    expect(isBlockedTarget('localhost.').blocked).toBe(true);
    expect(isBlockedTarget('LOCALHOST').blocked).toBe(true);
    expect(isBlockedTarget('api.localhost').blocked).toBe(true);
    expect(isBlockedTarget('api.localhost.').blocked).toBe(true);
    expect(isBlockedTarget('ff02::1').blocked).toBe(true);
    // fe80::/10 spans fe80..febf — not just the fe80: prefix.
    expect(isBlockedTarget('febf::1').blocked).toBe(true);
    expect(isBlockedTarget('fec0::1').blocked).toBe(false);
  });

  it('still allows ordinary hosts and mapped private ranges', () => {
    expect(isBlockedTarget('example.com').blocked).toBe(false);
    expect(isBlockedTarget('10.0.0.1').blocked).toBe(false);
    expect(isBlockedTarget('::ffff:10.0.0.1').blocked).toBe(false); // mapped private = homelab feature
    expect(isBlockedTarget('2001:db8::1').blocked).toBe(false);
    expect(isBlockedTarget('1.2.3.4.5').blocked).toBe(false); // not an inet_aton literal (5 parts)
  });

  it('blocks literal bypasses in URLs', () => {
    expect(assertSafeUrlShape('http://2130706433/').ok).toBe(false);
    expect(assertSafeUrlShape('http://127.1:8080/x').ok).toBe(false);
    expect(assertSafeUrlShape('http://[::ffff:127.0.0.1]/').ok).toBe(false);
    expect(assertSafeUrlShape('http://0177.0.0.1/metrics').ok).toBe(false);
    expect(assertSafeUrlShape('http://10.0.0.5:9100/metrics').ok).toBe(true);
  });
});

describe('RBAC', () => {
  it('grants read to everyone, writes only to operator+', () => {
    expect(hasPermission('viewer', 'devices:read')).toBe(true);
    expect(hasPermission('viewer', 'devices:write')).toBe(false);
    expect(hasPermission('operator', 'devices:write')).toBe(true);
    expect(hasPermission('operator', 'users:manage')).toBe(false);
    expect(hasPermission('admin', 'users:manage')).toBe(true);
    expect(hasPermission(undefined, 'devices:read')).toBe(false);
  });

  it('lists exactly the permissions the routes actually use (P2.15)', () => {
    // Every permission in the table must be requested by at least one route —
    // unused entries (auth:login, system:manage) were removed, not forgotten.
    expect(Object.keys(PERMISSIONS).sort()).toEqual(
      [
        'alerts:ack',
        'alerts:manage',
        'alerts:read',
        'audit:read',
        'automation:manage',
        'automation:read',
        'devices:delete',
        'devices:read',
        'devices:write',
        'discovery:run',
        'docker:control',
        'docker:hosts:manage',
        'docker:read',
        'events:read',
        'monitoring:manage',
        'monitoring:read',
        'monitoring:token:rotate',
        'storage:read',
        'system:read',
        'topology:read',
        'topology:write',
        'users:manage',
      ].sort(),
    );
    // The removed permissions must be gone.
    expect(PERMISSIONS).not.toHaveProperty('auth:login');
    expect(PERMISSIONS).not.toHaveProperty('system:manage');
  });
});

describe('JWT', () => {
  it('signs and verifies access tokens', () => {
    const token = signAccessToken({ id: 1, username: 'admin', role: 'admin' });
    const payload = verifyAccessToken(token);
    expect(payload.sub).toBe('1');
    expect(payload.role).toBe('admin');
    expect(payload.type).toBe('access');
  });

  it('rejects tampered tokens', () => {
    const token = signAccessToken({ id: 1, username: 'admin', role: 'admin' });
    expect(() => verifyAccessToken(token + 'x')).toThrow();
  });
});
