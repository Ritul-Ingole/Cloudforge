import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, SessionRow } from '../../types.js';

/** Sessions store only the hash of the cookie token (AUTH_AND_TENANCY section 2). */
export function sessionsRepository(c: Client) {
  return {
    create(input: Omit<Prisma.SessionUncheckedCreateInput, 'id'>): Promise<SessionRow> {
      return c.session.create({ data: { id: newId(), ...input } });
    },
    findByTokenHash(tokenHash: string): Promise<SessionRow | null> {
      return c.session.findUnique({ where: { tokenHash } });
    },
    /** Moves `lastSeenAt` and the idle expiry forward. Returns null when the session does not exist. */
    async touch(id: string, patch: { lastSeenAt: Date; idleExpiresAt: Date }): Promise<SessionRow | null> {
      const rows = await c.session.updateManyAndReturn({ where: { id }, data: patch });
      return rows[0] ?? null;
    },
    /** Revokes a session that is not revoked yet. Returns false when nothing changed. */
    async revoke(id: string, at: Date): Promise<boolean> {
      const result = await c.session.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: at } });
      return result.count === 1;
    },
  };
}

export type SessionsRepository = ReturnType<typeof sessionsRepository>;
