import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword, hashToken } from '../../src/security/password.js';

describe('password hashing (scrypt)', () => {
  it('hashes and verifies a correct password', () => {
    const hash = hashPassword('correct horse battery staple');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(verifyPassword('correct horse battery staple', hash)).toBe(true);
  });

  it('rejects a wrong password', () => {
    const hash = hashPassword('secret');
    expect(verifyPassword('wrong', hash)).toBe(false);
  });

  it('produces unique salts', () => {
    const a = hashPassword('same');
    const b = hashPassword('same');
    expect(a).not.toBe(b);
  });

  it('rejects malformed stored hashes', () => {
    expect(verifyPassword('x', 'not-a-hash')).toBe(false);
    expect(verifyPassword('x', 'scrypt$broken')).toBe(false);
  });

  it('hashes tokens deterministically', () => {
    const t = 'a-random-token-value';
    expect(hashToken(t)).toBe(hashToken(t));
    expect(hashToken(t)).not.toBe(t);
  });
});
