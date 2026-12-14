import type { Role } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { appendAudit, lockOwnerMemberships } from '@cloudforge/db';
import type { UserRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { actorOf, auditActor } from './audit-actor.js';

export type MemberRow = { user: UserRow; role: Role; createdAt: Date };

export type MemberService = {
  list(orgId: string): Promise<MemberRow[]>;
  /** Changes a role. Checks `members.manage` against the current and the new role, and protects the last owner. */
  changeRole(
    orgId: string,
    subject: AuthzSubject,
    targetUserId: string,
    role: Role,
    opts?: { requestId?: string | null },
  ): Promise<MemberRow>;
  /**
   * Removes a member. A user may remove themselves (blocked only by the last-owner rule); removing
   * anyone else needs `members.manage` for the target's role. An API key can never leave.
   */
  remove(
    orgId: string,
    subject: AuthzSubject,
    targetUserId: string,
    opts?: { requestId?: string | null },
  ): Promise<void>;
};

function notFound(): AppError {
  return new AppError('NOT_FOUND', 'Member not found.');
}

function lastOwner(): AppError {
  return new AppError('LAST_OWNER', 'An organization needs at least one owner.');
}

/** True when the change would leave the organization without an owner. */
function removesLastOwner(owners: string[], targetUserId: string, newRole: Role | null): boolean {
  return owners.length === 1 && owners.includes(targetUserId) && newRole !== 'owner';
}

/**
 * Member use cases. Mutations lock the owner memberships so concurrent demotions cannot remove the
 * last owner.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#6-authorization
 */
export function createMemberService(deps: ServiceDeps): MemberService {
  const { db } = deps;

  return {
    async list(orgId) {
      const memberships = await db.forOrg(orgId).memberships.listByOrg();
      // shortcut: one user query per member; the list is unpaged and organizations are small. Batch it if orgs grow.
      const rows = await Promise.all(
        memberships.map(async (m) => ({ m, user: await db.global.users.findById(m.userId) })),
      );
      return rows.flatMap(({ m, user }) =>
        user === null ? [] : [{ user, role: m.role, createdAt: m.createdAt }],
      );
    },

    async changeRole(orgId, subject, targetUserId, role, opts) {
      assertCan(subject, 'members.manage');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      return db.withTransaction(async (tx) => {
        const owners = await lockOwnerMemberships(tx, orgId);
        const scoped = tx.forOrg(orgId);
        const target = await scoped.memberships.get(targetUserId);
        if (target === null) throw notFound();
        assertCan(subject, 'members.manage', { kind: 'member', targetRole: target.role });
        assertCan(subject, 'members.manage', { kind: 'member', targetRole: role });
        const user = await tx.global.users.findById(targetUserId);
        if (user === null) throw notFound();
        if (target.role === role) return { user, role: target.role, createdAt: target.createdAt };
        if (removesLastOwner(owners, targetUserId, role)) throw lastOwner();
        const updated = await scoped.memberships.updateRole(targetUserId, role);
        if (updated === null) throw notFound();
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'member.role_changed',
          target: { kind: 'user', id: targetUserId },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { from: target.role, to: role },
        });
        return { user, role: updated.role, createdAt: updated.createdAt };
      });
    },

    async remove(orgId, subject, targetUserId, opts) {
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      const self = subject.principal.kind === 'user' && subject.principal.userId === targetUserId;
      // Coarse check first so a caller without the permission learns nothing about the target.
      if (!self) assertCan(subject, 'members.manage');
      await db.withTransaction(async (tx) => {
        const owners = await lockOwnerMemberships(tx, orgId);
        const scoped = tx.forOrg(orgId);
        const target = await scoped.memberships.get(targetUserId);
        if (target === null) throw notFound();
        if (!self) assertCan(subject, 'members.manage', { kind: 'member', targetRole: target.role });
        if (removesLastOwner(owners, targetUserId, null)) throw lastOwner();
        await scoped.memberships.remove(targetUserId);
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'member.removed',
          target: { kind: 'user', id: targetUserId },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { self },
        });
      });
    },
  };
}
