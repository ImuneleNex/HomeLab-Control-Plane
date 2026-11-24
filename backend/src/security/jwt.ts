import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';
import { getConfig } from '../config.js';

export interface AccessTokenPayload {
  sub: string;
  username: string;
  role: string;
  /** per-user token generation counter — logout bumps it to revoke access tokens (P1.3) */
  epoch: number;
  /** token id for revocation checks */
  jti: string;
  type: 'access';
  iat: number;
  exp: number;
}

export function signAccessToken(user: {
  id: number | bigint;
  username: string;
  role: string;
  epoch?: number;
}): string {
  const cfg = getConfig();
  return jwt.sign(
    {
      sub: String(user.id),
      username: user.username,
      role: user.role,
      epoch: user.epoch ?? 0,
      type: 'access',
      jti: cryptoRandom(),
    },
    cfg.JWT_SECRET,
    { expiresIn: cfg.JWT_ACCESS_TTL },
  );
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  const cfg = getConfig();
  const decoded = jwt.verify(token, cfg.JWT_SECRET) as jwt.JwtPayload;
  if (decoded.type !== 'access') throw new Error('invalid token type');
  return decoded as AccessTokenPayload;
}

function cryptoRandom(): string {
  return randomBytes(16).toString('hex');
}
