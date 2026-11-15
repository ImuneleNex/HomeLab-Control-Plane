import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';

const SCRYPT_N = 2 ** 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const SALT_LEN = 16;

export interface PasswordHash {
  /** scrypt hash in PHC-ish string format: scrypt$N$r$p$salt$hash (hex) */
  hash: string;
  algorithm: 'scrypt';
}

/** Hash a password using scrypt with a random per-user salt. */
export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_LEN);
  const derived = scryptSync(password, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 128 * SCRYPT_N * SCRYPT_R * 2,
  });
  return [
    'scrypt',
    SCRYPT_N.toString(36),
    SCRYPT_R.toString(36),
    SCRYPT_P.toString(36),
    salt.toString('hex'),
    derived.toString('hex'),
  ].join('$');
}

/** Constant-time verification of a password against a stored hash. */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  const salt = Buffer.from(saltHex!, 'hex');
  const expected = Buffer.from(hashHex!, 'hex');
  const derived = scryptSync(password, salt, expected.length, {
    N: parseInt(n!, 36),
    r: parseInt(r!, 36),
    p: parseInt(p!, 36),
    maxmem: 128 * parseInt(n!, 36) * parseInt(r!, 36) * 2,
  });
  return timingSafeEqual(derived, expected);
}

/** Quick SHA-256 digest for opaque tokens (refresh tokens, agent tokens). */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
