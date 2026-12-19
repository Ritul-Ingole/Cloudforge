import { policyVersion, Dec } from '@cloudforge/compiler';
import type { ApprovePlanRequest, PrincipalRef } from '@cloudforge/contracts';
import { OrgPolicySettingsSchema } from '@cloudforge/contracts';
import { AppError, newId, sanitizeText } from '@cloudforge/core';
import { appendAudit, recordDomainEvent } from '@cloudforge/db';
import type { ApprovalRow, OperationRow, TxDb } from '@cloudforge/db';
import type { Actor, ServiceDeps } from '../deps.js';
import { buildApprovalBinding, bindingDigest, canonicalMoney } from '../domain/approval-binding.js';
import { assertCan, can } from '../domain/authz.js';
import type { AuthzSubject, Permission } from '../domain/authz.js';
import { auditActor } from './audit-actor.js';
import { costStatusOf, decimalText, principalRef } from './environments.js';
import type { OperationView } from './plans.js';
import { createTransitionService } from './transitions.js';
import type { TransitionService } from './transitions.js';

export type ApprovalView = { row: ApprovalRow; approver: PrincipalRef };

export type ApprovalService = {
  /**
   * Approves the current execution plan of an `awaiting_approval` plan and, with `applyImmediately` and a
   * free mutex, queues the apply operation in the same transaction (otherwise `operation` is null).
   */
  approve(
    orgId: string,
    actor: Actor,
    subject: AuthzSubject,
    planId: string,
    req: ApprovePlanRequest,
    opts?: { requestId?: string | null },
  ): Promise<{ approval: ApprovalView; operation: OperationView | null }>;
  /** Revokes an active approval. Only its approver or an owner or admin may. */
  revoke(
    orgId: string,
    actor: Actor,
    subject: AuthzSubject,
    approvalId: string,
    opts?: { requestId?: string | null },
  ): Promise<ApprovalView>;
  /**
   * Queues the apply operation of an `approved` plan for one of its active approvals (`applyPlan`). The
   * worker checks the approval again when it starts.
   */
  apply(
    orgId: string,
    actor: Actor,
    subject: AuthzSubject,
    planId: string,
    approvalId: string,
    opts?: { requestId?: string | null },
  ): Promise<OperationView>;
  /** Marks every active approval of the plan `invalidated` with `reason`. Returns how many changed. */
  invalidateForPlan(tx: TxDb, orgId: string, planId: string, reason: string): Promise<number>;
};

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);
const notReady = (): AppError => new AppError('PLAN_NOT_READY', 'The plan is not ready for this action.');
const denied = (code: string, message: string): AppError =>
  new AppError('POLICY_DENIED', message, { details: [{ code, message }] });

const KNOWN_COST = ['exact', 'estimated', 'provisional'];

/** Active approvals of the plan become `invalidated` with `reason`. */
export async function invalidateActiveApprovals(
  tx: TxDb,
  transitions: TransitionService,
  orgId: string,
  planId: string,
  reason: string,
): Promise<number> {
  const active = await tx.forOrg(orgId).approvals.listActiveByPlan(planId);
  for (const approval of active) {
    await transitions.approval(tx, {
      organizationId: orgId,
      approvalId: approval.id,
      to: 'invalidated',
      reason,
    });
  }
  return active.length;
}

/**
 * After an approval ended (revoked or expired): an `approved` plan goes back to `awaiting_approval` while
 * its execution plan is fresh, otherwise to `expired`. Plans in any other status are left alone. The
 * caller holds the environment lock.
 *
 * @see docs/specs/API.md#9-plans-and-approvals
 */
export async function settlePlanAfterApproval(
  tx: TxDb,
  transitions: TransitionService,
  orgId: string,
  planId: string,
  now: Date,
): Promise<void> {
  const org = tx.forOrg(orgId);
  const plan = await org.plans.lock(planId);
  if (plan === null || plan.status !== 'approved') return;
  const executionPlan =
    plan.executionPlanId === null ? null : await org.plans.getExecutionPlan(plan.executionPlanId);
  const fresh =
    executionPlan !== null && executionPlan.status === 'accepted' && executionPlan.expiresAt > now;
  await transitions.plan(
    tx,
    fresh
      ? { organizationId: orgId, planId, to: 'awaiting_approval' }
      : { organizationId: orgId, planId, to: 'expired', reason: 'execution_plan_expired' },
  );
}

/**
 * Expires one approval whose time has passed, then settles its plan. Returns false when the approval is
 * missing, no longer active or not yet due (the check is repeated under the environment lock).
 */
export async function expireApproval(
  tx: TxDb,
  transitions: TransitionService,
  orgId: string,
  approvalId: string,
  now: Date,
): Promise<boolean> {
  const org = tx.forOrg(orgId);
  const peek = await org.approvals.get(approvalId);
  if (peek === null) return false;
  const plan = await org.plans.get(peek.planId);
  if (plan === null) return false;
  if ((await org.environments.lock(plan.environmentId)) === null) return false;
  const approval = await org.approvals.get(approvalId);
  if (approval === null || approval.status !== 'active' || approval.expiresAt > now) return false;
  await transitions.approval(tx, { organizationId: orgId, approvalId, to: 'expired' });
  await settlePlanAfterApproval(tx, transitions, orgId, approval.planId, now);
  return true;
}

/**
 * Expires a plan that is `awaiting_approval` or `approved`, invalidating its active approvals first with
 * `approvalReason` (default: the transition service's own reason). With `executionExpiredBefore` the plan
 * is expired only when its execution plan expired at or before that time. Returns false when nothing
 * changed.
 */
export async function expireOpenPlan(
  tx: TxDb,
  transitions: TransitionService,
  orgId: string,
  planId: string,
  opts: { reason: string; approvalReason?: string; executionExpiredBefore?: Date },
): Promise<boolean> {
  const org = tx.forOrg(orgId);
  const peek = await org.plans.get(planId);
  if (peek === null) return false;
  if ((await org.environments.lock(peek.environmentId)) === null) return false;
  const plan = await org.plans.lock(planId);
  if (plan === null || (plan.status !== 'awaiting_approval' && plan.status !== 'approved')) return false;
  if (opts.executionExpiredBefore !== undefined) {
    const executionPlan =
      plan.executionPlanId === null ? null : await org.plans.getExecutionPlan(plan.executionPlanId);
    if (executionPlan !== null && executionPlan.expiresAt > opts.executionExpiredBefore) return false;
  }
  if (opts.approvalReason !== undefined) {
    await invalidateActiveApprovals(tx, transitions, orgId, planId, opts.approvalReason);
  }
  await transitions.plan(tx, { organizationId: orgId, planId, to: 'expired', reason: opts.reason });
  return true;
}

/**
 * Approval use cases.
 *
 * @see docs/specs/API.md#9-plans-and-approvals
 * @see docs/specs/STATE_MACHINES.md#3-approval
 */
export function createApprovalService(deps: ServiceDeps & { approvalTtlMinutes: number }): ApprovalService {
  const { db, clock } = deps;
  const transitions = createTransitionService(deps);

  const idOf = (actor: Actor): { kind: 'user' | 'api_key'; id: string } => {
    if (actor.kind === 'user') return { kind: 'user', id: actor.userId };
    if (actor.kind === 'api_key') return { kind: 'api_key', id: actor.apiKeyId };
    throw new AppError('FORBIDDEN', 'Only a user or an API key can approve a plan.');
  };

  async function approvalView(orgId: string, row: ApprovalRow): Promise<ApprovalView> {
    return {
      row,
      approver: await principalRef(db, orgId, {
        userId: row.approverUserId,
        apiKeyId: row.approverApiKeyId,
      }),
    };
  }

  return {
    async approve(orgId, actor, subject, planId, req, opts) {
      const approver = idOf(actor);
      if (!can(subject, 'plans.approve_local') && !can(subject, 'plans.approve_aws')) {
        assertCan(subject, 'plans.approve_local');
      }
      const requestId = opts?.requestId ?? null;

      const result = await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const now = clock.now();
        const peek = await org.plans.get(planId);
        if (peek === null) throw notFound('Plan');
        // Lock order: environment, plan, approvals.
        const env = await org.environments.lock(peek.environmentId);
        if (env === null) throw notFound('Environment');
        const plan = await org.plans.lock(planId);
        if (plan === null) throw notFound('Plan');
        if (plan.status !== 'awaiting_approval' || plan.executionPlanId === null) throw notReady();
        const executionPlan = await org.plans.getExecutionPlan(plan.executionPlanId);
        if (executionPlan === null || executionPlan.status !== 'accepted' || executionPlan.expiresAt <= now) {
          throw notReady();
        }
        if (executionPlan.executionPlanDigest !== req.executionPlanDigest) {
          throw new AppError('EXECUTION_PLAN_MISMATCH', 'The execution plan changed since it was read.');
        }
        const policyRow = await org.orgPolicies.get();
        if (policyRow === null) throw notFound('Organization policy');
        if (policyVersion(policyRow.version) !== plan.policyVersion) throw notReady();

        const permission: Permission =
          executionPlan.targetKind === 'aws' ? 'plans.approve_aws' : 'plans.approve_local';
        assertCan(subject, permission, {
          kind: 'plan',
          targetKind: executionPlan.targetKind,
          createdByUserId: plan.createdByUserId,
        });

        const settings = OrgPolicySettingsSchema.parse(policyRow.settings);
        if (KNOWN_COST.includes(costStatusOf(plan.costStatus))) {
          const estimate = plan.costHourlyUsd === null ? null : Dec.parse(decimalText(plan.costHourlyUsd));
          if (estimate !== null && Dec.parse(req.acknowledgedCostUsdPerHour).cmp(estimate) < 0) {
            throw denied(
              'approval.ceiling_below_estimate',
              'The acknowledged hourly cost is below the estimated hourly cost.',
            );
          }
        } else if (settings.failOnUnknownCost) {
          throw denied(
            'approval.unknown_cost_not_allowed',
            'The organization policy does not allow approving a plan with an unknown cost.',
          );
        } else if (req.acknowledgeUnknownCost !== true) {
          throw denied(
            'approval.unknown_cost_unacknowledged',
            'The cost is partly or fully unknown. Set acknowledgeUnknownCost to approve.',
          );
        }

        const target = await org.targets.get(env.targetId);
        const specRevision = await org.specRevisions.get(plan.specRevisionId);
        if (target === null || specRevision === null) throw notFound('Plan inputs');
        const minutes = req.expiresInMinutes ?? deps.approvalTtlMinutes;
        const expiresAt = new Date(now.getTime() + minutes * 60_000);
        const binding = buildApprovalBinding({
          organizationId: orgId,
          environment: env,
          plan,
          executionPlan,
          specRevision,
          target,
          approver,
          ceiling: req.acknowledgedCostUsdPerHour,
          approvedAt: now,
          expiresAt,
        });
        // The mutex is read under the environment lock, before anything is written.
        const mutexFree = env.activeOperationId === null;

        const approval = await org.approvals.insert({
          planId: plan.id,
          executionPlanId: executionPlan.id,
          approverUserId: approver.kind === 'user' ? approver.id : null,
          approverApiKeyId: approver.kind === 'api_key' ? approver.id : null,
          binding,
          bindingDigest: bindingDigest(binding),
          costCeilingUsdPerHour: canonicalMoney(req.acknowledgedCostUsdPerHour),
          expiresAt,
        });
        await transitions.plan(tx, { organizationId: orgId, planId: plan.id, to: 'approved' });
        await recordDomainEvent(tx, {
          organizationId: orgId,
          type: 'approval.created',
          subject: { kind: 'approval', id: approval.id },
          environmentId: env.id,
          correlationId: requestId,
          data: {
            approvalId: approval.id,
            planId: plan.id,
            environmentId: env.id,
            expiresAt: expiresAt.toISOString(),
            costCeilingUsdPerHour: binding.costCeilingUsdPerHour,
          },
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'plan.approved',
          target: { kind: 'plan', id: plan.id },
          outcome: 'success',
          requestId,
          metadata: {
            approvalId: approval.id,
            environmentId: env.id,
            executionPlanId: executionPlan.id,
            costCeilingUsdPerHour: binding.costCeilingUsdPerHour,
            ...(req.comment === undefined ? {} : { comment: sanitizeText(req.comment, { maxLength: 500 }) }),
          },
        });

        let operationId: string | null = null;
        if (req.applyImmediately && mutexFree) {
          operationId = (
            await transitions.claimEnvironmentMutex(tx, {
              organizationId: orgId,
              environmentId: env.id,
              operation: {
                type: 'apply',
                planId: plan.id,
                requestedBy: `${approver.kind}:${approver.id}`,
                correlationId: requestId ?? newId(),
              },
            })
          ).operationId;
        }
        return { approvalId: approval.id, operationId };
      });

      const org = db.forOrg(orgId);
      const row = await org.approvals.get(result.approvalId);
      if (row === null) throw notFound('Approval');
      const view = await approvalView(orgId, row);
      let operation: OperationView | null = null;
      if (result.operationId !== null) {
        const op: OperationRow | null = await org.operations.get(result.operationId);
        if (op !== null) operation = { row: op, requestedBy: view.approver };
      }
      return { approval: view, operation };
    },

    async revoke(orgId, actor, subject, approvalId, opts) {
      if (actor.kind !== 'user') {
        throw new AppError('SCOPE_INSUFFICIENT', 'Only a signed-in user can revoke an approval.');
      }
      const requestId = opts?.requestId ?? null;
      await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const peek = await org.approvals.get(approvalId);
        if (peek === null) throw notFound('Approval');
        const plan = await org.plans.get(peek.planId);
        if (plan === null) throw notFound('Plan');
        if ((await org.environments.lock(plan.environmentId)) === null) throw notFound('Environment');
        const approval = await org.approvals.get(approvalId);
        if (approval === null) throw notFound('Approval');
        // Owners and admins hold plans.approve_aws; developers never do.
        if (approval.approverUserId !== actor.userId && !can(subject, 'plans.approve_aws')) {
          throw new AppError('FORBIDDEN', 'Only the approver or an administrator can revoke this approval.');
        }
        if (approval.status !== 'active') {
          throw new AppError(
            approval.status === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_INVALIDATED',
            `The approval is ${approval.status}, not active.`,
          );
        }
        await transitions.approval(tx, { organizationId: orgId, approvalId, to: 'revoked' });
        await settlePlanAfterApproval(tx, transitions, orgId, approval.planId, clock.now());
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'approval.revoked',
          target: { kind: 'approval', id: approvalId },
          outcome: 'success',
          requestId,
          metadata: { planId: approval.planId, environmentId: plan.environmentId },
        });
      });
      const row = await db.forOrg(orgId).approvals.get(approvalId);
      if (row === null) throw notFound('Approval');
      return approvalView(orgId, row);
    },

    async apply(orgId, actor, subject, planId, approvalId, opts) {
      assertCan(subject, 'plans.create');
      const who = idOf(actor);
      const requestId = opts?.requestId ?? null;
      const operationId = await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const now = clock.now();
        const peek = await org.plans.get(planId);
        if (peek === null) throw notFound('Plan');
        const env = await org.environments.lock(peek.environmentId);
        if (env === null) throw notFound('Environment');
        const plan = await org.plans.lock(planId);
        if (plan === null) throw notFound('Plan');
        const approval = await org.approvals.get(approvalId);
        if (approval === null || approval.planId !== plan.id) throw notFound('Approval');
        if (approval.status === 'expired' || (approval.status === 'active' && approval.expiresAt <= now)) {
          throw new AppError('APPROVAL_EXPIRED', 'The approval has expired.');
        }
        if (approval.status === 'revoked' || approval.status === 'invalidated') {
          throw new AppError('APPROVAL_INVALIDATED', `The approval is ${approval.status}.`);
        }
        if (approval.status !== 'active' || plan.status !== 'approved') throw notReady();
        if (
          ['deleting', 'deleted', 'needs_intervention'].includes(env.status) ||
          env.deleteRequestedAt !== null
        ) {
          throw new AppError(
            'ENVIRONMENT_STATE_INVALID',
            'The environment cannot be applied in its current state.',
          );
        }
        // Throws ENVIRONMENT_BUSY before it writes anything when the mutex is held.
        const claim = await transitions.claimEnvironmentMutex(tx, {
          organizationId: orgId,
          environmentId: env.id,
          operation: {
            type: 'apply',
            planId: plan.id,
            requestedBy: `${who.kind}:${who.id}`,
            correlationId: requestId ?? newId(),
          },
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'plan.apply_requested',
          target: { kind: 'plan', id: plan.id },
          outcome: 'success',
          requestId,
          metadata: { approvalId, environmentId: env.id, operationId: claim.operationId },
        });
        return claim.operationId;
      });
      const op = await db.forOrg(orgId).operations.get(operationId);
      if (op === null) throw notFound('Operation');
      return {
        row: op,
        requestedBy: await principalRef(db, orgId, {
          userId: who.kind === 'user' ? who.id : null,
          apiKeyId: who.kind === 'api_key' ? who.id : null,
        }),
      };
    },

    invalidateForPlan: (tx, orgId, planId, reason) =>
      invalidateActiveApprovals(tx, transitions, orgId, planId, reason),
  };
}
