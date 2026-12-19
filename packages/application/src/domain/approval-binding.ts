import type { CostStatus, TargetKind } from '@cloudforge/contracts';
import { Dec } from '@cloudforge/compiler';
import { AppError, canonicalJson, sha256Hex } from '@cloudforge/core';
import type { EnvironmentRow, ExecutionPlanRow, PlanRow, SpecRevisionRow, TargetRow } from '@cloudforge/db';
import { costStatusOf, decimalText } from '../services/environments.js';

/**
 * Everything an approval authorizes. The worker checks each field again before it applies.
 *
 * @see docs/specs/API.md#9-plans-and-approvals
 */
export type ApprovalBinding = {
  organizationId: string;
  environmentId: string;
  planId: string;
  planDigest: string;
  executionPlanId: string;
  executionPlanDigest: string;
  executionArtifactSha256: string | null;
  commitSha: string;
  specRevisionId: string;
  specDigest: string;
  targetId: string;
  targetKind: TargetKind;
  targetConfigVersion: number;
  targetLiveEnabled: boolean;
  compilerVersion: string;
  catalogVersion: string;
  policyVersion: string;
  pricingVersion: string;
  allowedOperation: 'apply';
  costCeilingUsdPerHour: string;
  estimatedCostUsdPerHour: string | null;
  costStatus: CostStatus;
  approver: { kind: 'user' | 'api_key'; id: string };
  approvedAt: string;
  expiresAt: string;
};

/** Money as the canonical decimal text stored in the database (at most 6 decimals, trailing zeros trimmed). */
export const canonicalMoney = (text: string): string => Dec.parse(text).toFixedTrim(6);

/**
 * Builds the binding of one approval. Decimals are canonical strings and dates are ISO-8601. A plan
 * without a digest cannot be approved. A saved-plan artifact is not supported yet, so an execution plan
 * that has one is refused instead of being bound without its hash.
 *
 * @see docs/specs/API.md#9-plans-and-approvals
 */
export function buildApprovalBinding(i: {
  organizationId: string;
  environment: Pick<EnvironmentRow, 'id'>;
  plan: Pick<
    PlanRow,
    | 'id'
    | 'planDigest'
    | 'commitSha'
    | 'compilerVersion'
    | 'catalogVersion'
    | 'policyVersion'
    | 'pricingVersion'
    | 'costStatus'
  > & { costHourlyUsd: { toFixed(digits: number): string } | null };
  executionPlan: Pick<ExecutionPlanRow, 'id' | 'executionPlanDigest' | 'artifactId'>;
  specRevision: Pick<SpecRevisionRow, 'id' | 'specDigest'>;
  target: Pick<TargetRow, 'id' | 'kind' | 'configVersion' | 'liveEnabled'>;
  approver: { kind: 'user' | 'api_key'; id: string };
  ceiling: string;
  approvedAt: Date;
  expiresAt: Date;
}): ApprovalBinding {
  const { plan, executionPlan, target } = i;
  if (plan.planDigest === null) throw new AppError('INTERNAL', 'A plan without a digest cannot be approved.');
  if (executionPlan.artifactId !== null) {
    throw new AppError('INTERNAL', 'Execution plans with a saved-plan artifact cannot be approved yet.');
  }
  return {
    organizationId: i.organizationId,
    environmentId: i.environment.id,
    planId: plan.id,
    planDigest: plan.planDigest,
    executionPlanId: executionPlan.id,
    executionPlanDigest: executionPlan.executionPlanDigest,
    executionArtifactSha256: null,
    commitSha: plan.commitSha,
    specRevisionId: i.specRevision.id,
    specDigest: i.specRevision.specDigest,
    targetId: target.id,
    targetKind: target.kind,
    targetConfigVersion: target.configVersion,
    targetLiveEnabled: target.liveEnabled,
    compilerVersion: plan.compilerVersion,
    catalogVersion: plan.catalogVersion,
    policyVersion: plan.policyVersion,
    pricingVersion: plan.pricingVersion,
    allowedOperation: 'apply',
    costCeilingUsdPerHour: canonicalMoney(i.ceiling),
    estimatedCostUsdPerHour: plan.costHourlyUsd === null ? null : decimalText(plan.costHourlyUsd),
    costStatus: costStatusOf(plan.costStatus),
    approver: i.approver,
    approvedAt: i.approvedAt.toISOString(),
    expiresAt: i.expiresAt.toISOString(),
  };
}

/** `sha256Hex(canonicalJson(binding))`. */
export function bindingDigest(b: ApprovalBinding): string {
  return sha256Hex(canonicalJson(b));
}
