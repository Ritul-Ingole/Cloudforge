import type { Role } from '@cloudforge/contracts';
import { AppError, randomToken, sha256Hex } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { InvitationRow, OrganizationRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { actorOf, auditActor } from './audit-actor.js';

const DAY_MS = 86_400_000;
const DEFAULT_EXPIRES_IN_DAYS = 7;

/** An invitation with the display name of its creator. `tokenHash` is on the row but is never mapped to a DTO. */
export type InvitationView = { invitation: InvitationRow; createdByDisplayName: string };

export type InvitationService = {
  /** The token and `acceptUrl` are returned here once and never again. */
  create(
    orgId: string,
    subject: AuthzSubject,
    input: { role: Role; expiresInDays?: number | undefined },
    opts?: { requestId?: string | null },
  ): Promise<{
    invitation: InvitationRow;
    createdByDisplayName: string;
    token: string;
    acceptUrl: string;
  }>;
  list(orgId: string): Promise<InvitationView[]>;
  /** 404 if missing, idempotent if already revoked, 409 CONFLICT if already accepted. */
  revoke(
    orgId: string,
    subject: AuthzSubject,
    invitationId: string,
    opts?: { requestId?: string | null },
  ): Promise<void>;
  accept(
    userId: string,
    token: string,
    opts?: { requestId?: string | null },
  ): Promise<OrganizationRow & { role: Role }>;
};

function invalid(): AppError {
  return new AppError('INVITATION_INVALID', 'The invitation is not valid.');
}

/**
 * Invitation use cases. Only the SHA-256 hash of the token is stored.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#8-invitations
 */
export function createInvitationService(deps: ServiceDeps & { webOrigin: string }): InvitationService {
  const { db, clock } = deps;

  return {
    async create(orgId, subject, input, opts) {
      assertCan(subject, 'invitations.manage', { kind: 'member', targetRole: input.role });
      if (subject.principal.kind !== 'user') {
        throw new AppError('FORBIDDEN', 'Only a user can create an invitation.');
      }
      const createdByUserId = subject.principal.userId;
      const days = input.expiresInDays ?? DEFAULT_EXPIRES_IN_DAYS;
      if (!Number.isInteger(days) || days < 1 || days > 7) {
        throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
          details: [{ path: '/expiresInDays', code: 'out_of_range', message: 'Must be between 1 and 7.' }],
        });
      }
      const token = randomToken(32);
      const invitation = await db.withTransaction(async (tx) => {
        const created = await tx.forOrg(orgId).invitations.create({
          role: input.role,
          tokenHash: sha256Hex(token),
          createdByUserId,
          expiresAt: new Date(clock.now().getTime() + days * DAY_MS),
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor({ kind: 'user', userId: createdByUserId }),
          action: 'invitation.created',
          target: { kind: 'invitation', id: created.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { role: input.role },
        });
        return created;
      });
      const creator = await db.global.users.findById(createdByUserId);
      return {
        invitation,
        createdByDisplayName: creator?.displayName ?? '',
        token,
        acceptUrl: `${deps.webOrigin}/invitations/accept?token=${encodeURIComponent(token)}`,
      };
    },

    async list(orgId) {
      const rows = await db.forOrg(orgId).invitations.listByOrg();
      // shortcut: one user query per invitation; organizations have few open invitations.
      return Promise.all(
        rows.map(async (invitation) => ({
          invitation,
          createdByDisplayName:
            (await db.global.users.findById(invitation.createdByUserId))?.displayName ?? '',
        })),
      );
    },

    async revoke(orgId, subject, invitationId, opts) {
      assertCan(subject, 'invitations.manage');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const invitation = await scoped.invitations.get(invitationId);
        if (invitation === null) throw new AppError('NOT_FOUND', 'Invitation not found.');
        assertCan(subject, 'invitations.manage', { kind: 'member', targetRole: invitation.role });
        if (invitation.acceptedAt !== null) {
          throw new AppError('CONFLICT', 'The invitation was already accepted.');
        }
        if (invitation.revokedAt !== null) return;
        const revoked = await scoped.invitations.revoke(invitationId, clock.now());
        if (!revoked) throw new AppError('CONFLICT', 'The invitation was already accepted.');
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'invitation.revoked',
          target: { kind: 'invitation', id: invitationId },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
        });
      });
    },

    async accept(userId, token, opts) {
      // The only cross-tenant read: it finds the organization. Everything after goes through forOrg.
      const found = await db.global.invitationsLookup.findByTokenHash(sha256Hex(token));
      if (found === null || found.status !== 'open') throw invalid();
      if (found.expiresAt <= clock.now()) {
        throw new AppError('INVITATION_EXPIRED', 'The invitation has expired.');
      }
      return db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(found.organizationId);
        const invitation = await scoped.invitations.get(found.id);
        if (invitation === null) throw invalid();
        if ((await scoped.memberships.get(userId)) !== null) {
          throw new AppError('CONFLICT', 'You are already a member of this organization.');
        }
        // Conditional update: only one of several simultaneous accepts can mark the invitation.
        const accepted = await scoped.invitations.markAccepted(invitation.id, userId, clock.now());
        if (accepted === null) throw invalid();
        await scoped.memberships.create({ userId, role: invitation.role });
        await appendAudit(tx, {
          organizationId: found.organizationId,
          actor: auditActor({ kind: 'user', userId }),
          action: 'invitation.accepted',
          target: { kind: 'invitation', id: invitation.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { role: invitation.role },
        });
        const org = await tx.global.organizations.findById(found.organizationId);
        if (org === null) throw invalid();
        return { ...org, role: invitation.role };
      });
    },
  };
}
