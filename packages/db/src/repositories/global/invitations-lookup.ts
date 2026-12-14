import type { Client } from '../../types.js';

/**
 * Finds an invitation by token hash before the organization is known. Used only to accept an
 * invitation: it returns the minimum needed to switch to `forOrg(organizationId)`, and every later
 * read and write goes through the tenant-scoped repositories. The row (including the hash) is never
 * returned.
 */
export function invitationsLookupRepository(c: Client) {
  return {
    async findByTokenHash(tokenHash: string): Promise<{
      id: string;
      organizationId: string;
      expiresAt: Date;
      status: 'open' | 'accepted' | 'revoked';
    } | null> {
      const row = await c.invitation.findUnique({
        where: { tokenHash },
        select: { id: true, organizationId: true, expiresAt: true, acceptedAt: true, revokedAt: true },
      });
      if (row === null) return null;
      const status = row.acceptedAt !== null ? 'accepted' : row.revokedAt !== null ? 'revoked' : 'open';
      return { id: row.id, organizationId: row.organizationId, expiresAt: row.expiresAt, status };
    },
  };
}

export type InvitationsLookupRepository = ReturnType<typeof invitationsLookupRepository>;
