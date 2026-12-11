import { newId } from '@cloudforge/core';
import type { Role } from '@cloudforge/contracts';
import type { Client, InvitationRow } from '../../types.js';

/** Invitations of one organization. Only the token hash is stored. */
export function invitationsRepository(c: Client, organizationId: string) {
  return {
    create(input: {
      role: Role;
      tokenHash: string;
      createdByUserId: string;
      expiresAt: Date;
    }): Promise<InvitationRow> {
      return c.invitation.create({ data: { id: newId(), organizationId, ...input } });
    },
    get(id: string): Promise<InvitationRow | null> {
      return c.invitation.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    findByTokenHash(tokenHash: string): Promise<InvitationRow | null> {
      return c.invitation.findFirst({ where: { organizationId, tokenHash } });
    },
    listByOrg(): Promise<InvitationRow[]> {
      return c.invitation.findMany({
        where: { organizationId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
    },
    /** Accepts an invitation that is still open. Returns null when it is missing, accepted or revoked. */
    async markAccepted(id: string, userId: string, at: Date): Promise<InvitationRow | null> {
      const rows = await c.invitation.updateManyAndReturn({
        where: { organizationId, id, acceptedAt: null, revokedAt: null },
        data: { acceptedAt: at, acceptedByUserId: userId },
      });
      return rows[0] ?? null;
    },
    /** Revokes an invitation that is still open. Returns false when nothing changed. */
    async revoke(id: string, at: Date): Promise<boolean> {
      const result = await c.invitation.updateMany({
        where: { organizationId, id, acceptedAt: null, revokedAt: null },
        data: { revokedAt: at },
      });
      return result.count === 1;
    },
  };
}

export type InvitationsRepository = ReturnType<typeof invitationsRepository>;
