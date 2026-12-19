import { Dec, policyVersion } from '@cloudforge/compiler';
import { OrgPolicySettingsSchema } from '@cloudforge/contracts';
import type { ApiKeyScope, TargetKind } from '@cloudforge/contracts';
import { AppError, canonicalJson } from '@cloudforge/core';
import type { Logger } from '@cloudforge/core';
import type { ApprovalRow, OperationRow, TxDb } from '@cloudforge/db';
import { bindingDigest, buildApprovalBinding, canonicalMoney } from '../domain/approval-binding.js';
import type { ApprovalBinding } from '../domain/approval-binding.js';
import { can } from '../domain/authz.js';
import type { AuthzSubject, Permission } from '../domain/authz.js';
import { settlePlanAfterApproval } from './approvals.js';
import { decimalText } from './environments.js';
import type { TransitionService } from './transitions.js';

/** Environment statuses an apply may start from, and the ones it sets itself. */
const START_STATUSES: readonly string[] = ['pending', 'failed', 'ready', 'degraded'];
const RUNNING_STATUSES: readonly string[] = ['provisioning', 'updating'];
const KNOWN_COST: readonly string[] = ['exact', 'estimated', 'provisional'];

/** The reason that, when it is the only one, sends the plan back for a new approval. */
export const APPROVAL_EXPIRED_REASON = 'approval_expired';

export type ApplyVerification =
  | { ok: true; approval: ApprovalRow; binding: ApprovalBinding; alreadyConsumed: boolean }
  | { ok: false; reasons: string[]; expiredOnly: boolean; approval: ApprovalRow | null };

/** The stored binding when it has the shape this code reads, else null (a tampered row). */
function readBinding(json: unknown): ApprovalBinding | null {
  if (typeof json !== 'object' || json === null) return null;
  const b = json as Record<string, unknown>;
  const approver = b['approver'];
  const approvedAt = b['approvedAt'];
  const expiresAt = b['expiresAt'];
  if (
    typeof b['executionPlanDigest'] !== 'string' ||
    typeof b['targetKind'] !== 'string' ||
    typeof approvedAt !== 'string' ||
    typeof expiresAt !== 'string' ||
    typeof b['policyVersion'] !== 'string' ||
    typeof b['costCeilingUsdPerHour'] !== 'string' ||
    typeof approver !== 'object' ||
    approver === null ||
    (approver as Record<string, unknown>)['kind'] === undefined ||
    typeof (approver as Record<string, unknown>)['id'] !== 'string' ||
    !['user', 'api_key'].includes(String((approver as Record<string, unknown>)['kind'])) ||
    Number.isNaN(Date.parse(approvedAt)) ||
    Number.isNaN(Date.parse(expiresAt))
  ) {
    return null;
  }
  return json as ApprovalBinding;
}

const permissionFor = (kind: TargetKind): Permission =>
  kind === 'aws' ? 'plans.approve_aws' : 'plans.approve_local';

/** True while the approver of the binding may still approve plans for the target kind (checked now). */
async function approverMayStillApprove(
  tx: TxDb,
  organizationId: string,
  binding: ApprovalBinding,
  settings: ReturnType<typeof OrgPolicySettingsSchema.parse>,
  now: Date,
): Promise<boolean> {
  const org = tx.forOrg(organizationId);
  const permission = permissionFor(binding.targetKind);
  if (binding.approver.kind === 'user') {
    const membership = await org.memberships.get(binding.approver.id);
    if (membership === null) return false;
    const subject: AuthzSubject = {
      principal: { kind: 'user', userId: binding.approver.id, sessionId: '', isDevUser: false },
      role: membership.role,
      orgPolicy: settings,
    };
    return can(subject, permission);
  }
  const key = await org.apiKeys.get(binding.approver.id);
  if (key === null || key.revokedAt !== null || (key.expiresAt !== null && key.expiresAt <= now))
    return false;
  const subject: AuthzSubject = {
    principal: {
      kind: 'api_key',
      apiKeyId: key.id,
      organizationId,
      scopes: key.scopes as ApiKeyScope[],
    },
    role: null,
    orgPolicy: settings,
  };
  return can(subject, permission);
}

/**
 * Checks, at execution time, everything the approval bound (QUEUE_AND_WORKER section 5.3). Every check is
 * evaluated and the failures are listed. The binding is rebuilt from the current rows with the stored
 * approver, approval time and expiry, and must equal the stored binding and its digest. Read-only: the caller
 * holds the environment and plan locks. An approval already `consumed` by this operation is accepted.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#53-apply
 */
export async function verifyApprovalAtExecution(
  tx: TxDb,
  input: {
    organizationId: string;
    operation: OperationRow;
    now: Date;
    artifactSha256: string | null;
    logger?: Logger;
  },
): Promise<ApplyVerification> {
  const { organizationId: orgId, operation, now } = input;
  if (operation.planId === null || operation.environmentId === null) {
    throw new AppError('INTERNAL', 'The apply operation has no plan or environment.');
  }
  const org = tx.forOrg(orgId);
  const fail = (reasons: string[], approval: ApprovalRow | null): ApplyVerification => ({
    ok: false,
    reasons,
    expiredOnly: reasons.length === 1 && reasons[0] === APPROVAL_EXPIRED_REASON,
    approval,
  });

  const plan = await org.plans.get(operation.planId);
  if (plan === null) return fail(['plan_missing'], null);
  const found = await org.approvals.findForApply(plan.id, operation.id);
  const active = found.filter((a) => a.status === 'active');
  if (active.length > 1) {
    input.logger?.error(
      { planId: plan.id, operationId: operation.id, count: active.length },
      'a plan has more than one active approval',
    );
    throw new AppError('INTERNAL', 'A plan has more than one active approval.');
  }
  const approval = found[0];
  if (approval === undefined) return fail(['approval_not_found'], null);
  const alreadyConsumed = approval.status === 'consumed';

  const reasons: string[] = [];
  const binding = readBinding(approval.binding);
  if (binding === null) return fail(['binding_invalid'], approval);

  if (alreadyConsumed) {
    if (plan.status !== 'applying') reasons.push('plan_not_applying');
  } else {
    if (approval.expiresAt <= now) reasons.push(APPROVAL_EXPIRED_REASON);
    if (plan.status !== 'approved') reasons.push('plan_not_approved');
  }

  const executionPlan =
    plan.executionPlanId === null ? null : await org.plans.getExecutionPlan(plan.executionPlanId);
  const env = await org.environments.get(operation.environmentId);
  const target = env === null ? null : await org.targets.get(env.targetId);
  const specRevision = await org.specRevisions.get(plan.specRevisionId);
  const policyRow = await org.orgPolicies.get();
  if (
    env === null ||
    target === null ||
    specRevision === null ||
    policyRow === null ||
    executionPlan === null
  ) {
    return fail([...reasons, 'inputs_missing'], approval);
  }

  if (executionPlan.status !== 'accepted') reasons.push('execution_plan_not_accepted');
  if (!alreadyConsumed && executionPlan.expiresAt <= now) reasons.push('execution_plan_expired');
  if (executionPlan.executionPlanDigest !== binding.executionPlanDigest)
    reasons.push('execution_plan_changed');
  if (input.artifactSha256 !== binding.executionArtifactSha256) reasons.push('artifact_changed');

  if (env.deleteRequestedAt !== null) reasons.push('delete_requested');
  const okStatuses = alreadyConsumed ? RUNNING_STATUSES : START_STATUSES;
  if (!okStatuses.includes(env.status)) reasons.push('environment_state');

  if (!target.enabled) reasons.push('target_disabled');
  if (target.liveEnabled !== binding.targetLiveEnabled) reasons.push('target_live_changed');
  if (target.configVersion !== binding.targetConfigVersion) reasons.push('target_config_changed');

  const policyChanged = policyVersion(policyRow.version) !== binding.policyVersion;
  if (policyChanged) reasons.push('policy_changed');
  const settings = OrgPolicySettingsSchema.parse(policyRow.settings);

  if (!(await approverMayStillApprove(tx, orgId, binding, settings, now)))
    reasons.push('approver_not_allowed');

  if (KNOWN_COST.includes(plan.costStatus) && plan.costHourlyUsd !== null) {
    const ceiling = Dec.parse(canonicalMoney(decimalText(approval.costCeilingUsdPerHour)));
    if (Dec.parse(decimalText(plan.costHourlyUsd)).cmp(ceiling) > 0) reasons.push('cost_above_ceiling');
  }

  const kindCount = await org.environments.countActiveByTargetKind(target.kind);
  if (kindCount > settings.quotas.maxActiveEnvironments[target.kind]) reasons.push('quota_exceeded');

  const rebuilt = buildApprovalBinding({
    organizationId: orgId,
    environment: env,
    plan,
    executionPlan,
    specRevision,
    target,
    approver: binding.approver,
    ceiling: decimalText(approval.costCeilingUsdPerHour),
    approvedAt: new Date(binding.approvedAt),
    expiresAt: new Date(binding.expiresAt),
  });
  if (
    canonicalJson(rebuilt) !== canonicalJson(binding) ||
    bindingDigest(rebuilt) !== approval.bindingDigest ||
    approval.expiresAt.getTime() !== Date.parse(binding.expiresAt)
  ) {
    reasons.push('binding_changed');
  }

  if (reasons.length > 0) return fail(reasons, approval);
  return { ok: true, approval, binding, alreadyConsumed };
}

const trace = (op: OperationRow) => ({ correlationId: op.correlationId, causationId: op.id });

/**
 * Starts the apply in the caller's transaction: consumes the approval, moves the plan to `applying` and the
 * environment to `provisioning` (never applied) or `updating`. Nothing changes when the approval was
 * already consumed by this operation. Call it only for an `ok` verification, with the same locks held.
 */
export async function beginApply(
  tx: TxDb,
  transitions: TransitionService,
  operation: OperationRow,
  verified: Extract<ApplyVerification, { ok: true }>,
): Promise<void> {
  if (verified.alreadyConsumed) return;
  const orgId = operation.organizationId;
  const env = await tx.forOrg(orgId).environments.get(operation.environmentId ?? '');
  if (env === null || operation.planId === null) throw new AppError('INTERNAL', 'The apply inputs are gone.');
  await transitions.approval(tx, {
    organizationId: orgId,
    approvalId: verified.approval.id,
    to: 'consumed',
    consumedByOperationId: operation.id,
    trace: trace(operation),
  });
  await transitions.plan(tx, {
    organizationId: orgId,
    planId: operation.planId,
    to: 'applying',
    trace: trace(operation),
  });
  await transitions.environment(tx, {
    organizationId: orgId,
    environmentId: env.id,
    to: env.lastAppliedPlanId === null ? 'provisioning' : 'updating',
    event: { operationId: operation.id, ...trace(operation) },
  });
}

/**
 * The effect of a failed verification, run in the outcome transaction. Only an expired approval sends the
 * plan back (`awaiting_approval` while its execution plan is fresh, else `expired`). Any other reason
 * invalidates the approval and expires the plan with the first reason as `statusReason`: the plan table has
 * no `approved` to `failed` edge, so QUEUE_AND_WORKER 5.3 "plan failed" is not possible (owner decision).
 * Every step is conditional on the current status, so a repeat changes nothing.
 */
export async function rejectApply(
  tx: TxDb,
  transitions: TransitionService,
  operation: OperationRow,
  failed: Extract<ApplyVerification, { ok: false }>,
  now: Date,
): Promise<void> {
  const orgId = operation.organizationId;
  if (operation.planId === null || operation.environmentId === null) return;
  const org = tx.forOrg(orgId);
  // Lock order: environment, plan, approval.
  await org.environments.lock(operation.environmentId);
  const plan = await org.plans.lock(operation.planId);
  if (plan === null || plan.status !== 'approved') return;
  const approval = failed.approval === null ? null : await org.approvals.get(failed.approval.id);
  if (approval !== null && approval.status === 'active') {
    await transitions.approval(tx, {
      organizationId: orgId,
      approvalId: approval.id,
      to: failed.expiredOnly ? 'expired' : 'invalidated',
      ...(failed.expiredOnly ? {} : { reason: (failed.reasons[0] ?? 'invalid').slice(0, 60) }),
      trace: trace(operation),
    });
  }
  if (failed.expiredOnly) {
    await settlePlanAfterApproval(tx, transitions, orgId, plan.id, now);
  } else {
    await transitions.plan(tx, {
      organizationId: orgId,
      planId: plan.id,
      to: 'expired',
      reason: (failed.reasons[0] ?? 'invalid').slice(0, 60),
      trace: trace(operation),
    });
  }
}
