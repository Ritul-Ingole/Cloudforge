import type { InvitationDto } from '@cloudforge/contracts';
import type { InvitationView } from '@cloudforge/application';

/** Maps an invitation to its DTO. The token hash is deliberately not copied. */
export function toInvitationDto({ invitation, createdByDisplayName }: InvitationView): InvitationDto {
  return {
    id: invitation.id,
    role: invitation.role,
    expiresAt: invitation.expiresAt.toISOString(),
    createdAt: invitation.createdAt.toISOString(),
    acceptedAt: invitation.acceptedAt?.toISOString() ?? null,
    revokedAt: invitation.revokedAt?.toISOString() ?? null,
    createdBy: { kind: 'user', id: invitation.createdByUserId, displayName: createdByDisplayName },
  };
}
