import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { config } from '../config';

export interface TokenPayload {
  sub: string;
  role: string;
  /** Partial token: user still needs to complete 2FA. */
  mfa?: boolean;
  /** Issued-at (seconds), set by jsonwebtoken; sessions issued before `users.sessions_invalidated_at` are refused. */
  iat?: number;
  /** Expiry (seconds), set by jsonwebtoken. */
  exp?: number;
  /** Session id: signing out revokes this one token (`revoked_sessions`) without touching the person's other devices. */
  jti?: string;
}

/**
 * One algorithm, named on both sides.
 *
 * `jwt.verify` without an `algorithms` list accepts whatever the token's own header asks for, which makes the token
 * a party to deciding how it is checked. Nothing here is exploitable with a symmetric secret the attacker does not
 * have, but the shape is the one behind every algorithm-confusion bug, and pinning it costs nothing.
 */
const ALGORITHM = 'HS256' as const;

export function signToken(payload: TokenPayload, expiresIn: string = '7d'): string {
  return jwt.sign({ ...payload, jti: payload.jti ?? randomUUID() }, config.jwtSecret, { expiresIn: expiresIn as any, algorithm: ALGORITHM });
}

export function verifyToken(token: string): TokenPayload | null {
  try {
    return jwt.verify(token, config.jwtSecret, { algorithms: [ALGORITHM] }) as TokenPayload;
  } catch {
    return null;
  }
}
