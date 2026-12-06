import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DjinnError } from './errors.js';
import type { FlowSession } from './types.js';
import { validateId } from './validation.js';

const TOKEN_FORMAT = /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function mintToken(
  sessionId: string,
  generation: number,
  ttlMs: number,
): { token: string; record: NonNullable<FlowSession['token']> } {
  const token = `${sessionId}.${randomBytes(32).toString('base64url')}`;
  return {
    token,
    record: {
      hash: hashToken(token),
      expiresAt: Date.now() + ttlMs,
      generation,
    },
  };
}

export function parseTokenSessionId(token: unknown): string {
  if (typeof token !== 'string' || !TOKEN_FORMAT.test(token)) {
    throw new DjinnError('INVALID_TOKEN', 'Invalid continuation token', 401);
  }
  const id = token.split('.')[0]!;
  try {
    validateId(id);
  } catch {
    throw new DjinnError('INVALID_TOKEN', 'Invalid continuation token', 401);
  }
  return id;
}

export function verifySessionToken(
  token: string,
  expected: FlowSession['token'],
  sessionId: string,
): void {
  if (!expected || !timingSafeEqual(Buffer.from(expected.hash, 'hex'), Buffer.from(hashToken(token), 'hex'))) {
    throw new DjinnError('INVALID_TOKEN', 'Invalid or consumed continuation token', 401, sessionId);
  }
  if (expected.expiresAt <= Date.now()) {
    throw new DjinnError('EXPIRED_TOKEN', 'Continuation token expired', 401, sessionId);
  }
}
