import type { OrgPolicySettings } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { OrgPolicySettingsSchema, appendAudit } from '@cloudforge/db';
import type { OrgPolicyRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { actorOf, auditActor } from './audit-actor.js';

export type OrgPolicyService = {
  /** The single policy row. Needs `policy.read`. */
  get(orgId: string, subject: AuthzSubject): Promise<OrgPolicyRow>;
  /**
   * Replaces the settings with one conditional UPDATE on `version = ifMatch`. Zero rows updated is
   * `409 VERSION_CONFLICT`. Needs `policy.update`; only users can hold it.
   */
  update(
    orgId: string,
    subject: AuthzSubject,
    settings: OrgPolicySettings,
    ifMatch: number,
    opts?: { requestId?: string | null },
  ): Promise<OrgPolicyRow>;
};

function changedKeys(before: unknown, after: OrgPolicySettings): string[] {
  const old = OrgPolicySettingsSchema.parse(before) as Record<string, unknown>;
  const next = after as Record<string, unknown>;
  return Object.keys(next).filter((key) => JSON.stringify(old[key]) !== JSON.stringify(next[key]));
}

/**
 * Org policy use cases. Expiring open plans and invalidating approvals on update arrives with
 * CF-039 and CF-051; before that no plans or approvals exist.
 *
 * @see docs/specs/POLICY_AND_COST.md#2-org-policy-settings
 */
export function createOrgPolicyService(deps: ServiceDeps): OrgPolicyService {
  const { db } = deps;

  return {
    async get(orgId, subject) {
      assertCan(subject, 'policy.read');
      const row = await db.forOrg(orgId).orgPolicies.get();
      if (row === null) throw new AppError('NOT_FOUND', 'Organization policy not found.');
      return row;
    },

    async update(orgId, subject, settings, ifMatch, opts) {
      assertCan(subject, 'policy.update');
      const actor = actorOf(subject.principal);
      if (actor === null || actor.kind !== 'user') {
        throw new AppError('FORBIDDEN', 'Only a user can change the organization policy.');
      }
      return await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        // The read only feeds the audit row. The decision is the conditional UPDATE below.
        const before = await scoped.orgPolicies.get();
        if (before === null) throw new AppError('NOT_FOUND', 'Organization policy not found.');
        const updated = await scoped.orgPolicies.update(settings, ifMatch, actor.userId);
        if (updated === null) {
          throw new AppError('VERSION_CONFLICT', 'The policy changed since it was read. Fetch it again.');
        }
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'policy.updated',
          target: { kind: 'org_policy', id: orgId },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { changedKeys: changedKeys(before.settings, settings), version: updated.version },
        });
        return updated;
      });
    },
  };
}
