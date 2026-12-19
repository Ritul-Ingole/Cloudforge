import type { OrgPolicySettings } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { OrgPolicySettingsSchema, appendAudit, listPlansOpenForApproval } from '@cloudforge/db';
import type { OrgPolicyRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { expireOpenPlan } from './approvals.js';
import { actorOf, auditActor } from './audit-actor.js';
import type { TransitionService } from './transitions.js';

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
 * Org policy use cases. An update also invalidates every active approval (`policy_changed`) and expires
 * the plans in `awaiting_approval` or `approved` (reason `policy_changed`), in the same transaction.
 *
 * @see docs/specs/POLICY_AND_COST.md#2-org-policy-settings
 * @see docs/specs/STATE_MACHINES.md#7-race-resolution
 */
export function createOrgPolicyService(
  deps: ServiceDeps & { transitions: TransitionService },
): OrgPolicyService {
  const { db, transitions } = deps;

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
        for (const open of await listPlansOpenForApproval(tx, orgId)) {
          await expireOpenPlan(tx, transitions, orgId, open.id, {
            reason: 'policy_changed',
            approvalReason: 'policy_changed',
          });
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
