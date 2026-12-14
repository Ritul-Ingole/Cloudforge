import { timingSafeEqual } from 'node:crypto';
import { hmacSha256Base64Url, randomToken, sha256Hex } from '@cloudforge/core';
import type { ServiceDeps } from '../deps.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** `lastSeenAt` and `idleExpiresAt` move at most once per this interval per session. */
const TOUCH_INTERVAL_MS = 5 * 60_000;

export type SessionValidation =
  | { ok: true; sessionId: string; userId: string; isDevUser: boolean; absoluteExpiresAt: Date }
  | { ok: false; reason: 'unknown' | 'expired' | 'revoked' };

export type SessionService = {
  create(
    userId: string,
    meta: { ip: string; userAgent: string | null },
  ): Promise<{ token: string; sessionId: string; absoluteExpiresAt: Date }>;
  validate(token: string): Promise<SessionValidation>;
  revoke(sessionId: string): Promise<void>;
  csrfTokenFor(sessionId: string): string;
  verifyCsrf(sessionId: string, presented: string | undefined): boolean;
};

/** Constant-time string comparison; the length check comes first because `timingSafeEqual` throws on unequal lengths. */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Cookie sessions: a random token whose SHA-256 hash is the only thing stored, idle (12 h, sliding)
 * and absolute (7 d) expiry, and an HMAC CSRF token derived from the session ID.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#2-sessions
 */
export function createSessionService(
  deps: ServiceDeps & { sessionSecret: Buffer; idleHours?: 12; absoluteDays?: 7 },
): SessionService {
  const idleMs = (deps.idleHours ?? 12) * HOUR_MS;
  const absoluteMs = (deps.absoluteDays ?? 7) * DAY_MS;
  const sessions = deps.db.global.sessions;

  return {
    // The session table has no ip or user-agent columns, so `meta` is accepted but not stored.
    async create(userId) {
      const token = randomToken(32);
      const now = deps.clock.now();
      const row = await sessions.create({
        userId,
        tokenHash: sha256Hex(token),
        lastSeenAt: now,
        idleExpiresAt: new Date(now.getTime() + idleMs),
        absoluteExpiresAt: new Date(now.getTime() + absoluteMs),
      });
      return { token, sessionId: row.id, absoluteExpiresAt: row.absoluteExpiresAt };
    },

    async validate(token) {
      const session = await sessions.findByTokenHash(sha256Hex(token));
      if (session === null) return { ok: false, reason: 'unknown' };
      if (session.revokedAt !== null) return { ok: false, reason: 'revoked' };
      const now = deps.clock.now();
      if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) {
        return { ok: false, reason: 'expired' };
      }
      const user = await deps.db.global.users.findById(session.userId);
      if (user === null) return { ok: false, reason: 'unknown' };
      if (now.getTime() - session.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
        await sessions.touch(session.id, {
          lastSeenAt: now,
          idleExpiresAt: new Date(now.getTime() + idleMs),
        });
      }
      return {
        ok: true,
        sessionId: session.id,
        userId: session.userId,
        isDevUser: user.isDevUser,
        absoluteExpiresAt: session.absoluteExpiresAt,
      };
    },

    async revoke(sessionId) {
      await sessions.revoke(sessionId, deps.clock.now());
    },

    csrfTokenFor(sessionId) {
      return hmacSha256Base64Url(deps.sessionSecret, sessionId);
    },

    verifyCsrf(sessionId, presented) {
      if (presented === undefined || presented === '') return false;
      return safeEqual(hmacSha256Base64Url(deps.sessionSecret, sessionId), presented);
    },
  };
}
