import { costStatusOf, decimalText } from '@cloudforge/application';
import type { OperationView, PlanView } from '@cloudforge/application';
import { PlanDocumentDtoSchema } from '@cloudforge/contracts';
import type { OperationDto, PlanDto, PlanSummaryDto } from '@cloudforge/contracts';
import type { ExecutionPlanRow, PlanRow } from '@cloudforge/db';
import { z } from 'zod';

const RecordSchema = z.record(z.string(), z.unknown());
const RecordListSchema = z.array(RecordSchema);
const DigestsSchema = z.record(z.string(), z.string());

export function toPlanSummaryDto(row: PlanRow): PlanSummaryDto {
  return {
    id: row.id,
    status: row.status,
    statusReason: row.statusReason,
    action: row.action,
    commitSha: row.commitSha,
    planningProfile: row.planningProfile,
    planDigest: row.planDigest,
    cost: {
      hourlyUsd: row.costHourlyUsd === null ? null : decimalText(row.costHourlyUsd),
      status: costStatusOf(row.costStatus),
    },
    createdAt: row.createdAt.toISOString(),
  };
}

function toExecutionPlanDto(row: ExecutionPlanRow): NonNullable<PlanDto['executionPlan']> {
  return {
    id: row.id,
    status: row.status,
    executionPlanDigest: row.executionPlanDigest,
    changeSummary: RecordSchema.catch({}).parse(row.changeSummary),
    conformance: RecordSchema.catch({}).parse(row.conformance),
    policyResult: RecordListSchema.catch([]).parse(row.policyResult),
    imageDigests: DigestsSchema.catch({}).parse(row.imageDigests),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

export function toPlanDto(view: PlanView): PlanDto {
  const { row } = view;
  const approval = view.activeApproval;
  return {
    ...toPlanSummaryDto(row),
    environmentId: row.environmentId,
    specRevisionId: row.specRevisionId,
    versions: {
      compiler: row.compilerVersion,
      catalog: row.catalogVersion,
      policy: row.policyVersion,
      pricing: row.pricingVersion,
    },
    document: PlanDocumentDtoSchema.parse(row.document),
    executionPlan: view.executionPlan === null ? null : toExecutionPlanDto(view.executionPlan),
    activeApproval:
      approval === null
        ? null
        : {
            id: approval.row.id,
            planId: approval.row.planId,
            executionPlanId: approval.row.executionPlanId,
            status: approval.row.status,
            approver: approval.approver,
            costCeilingUsdPerHour: decimalText(approval.row.costCeilingUsdPerHour),
            bindingDigest: approval.row.bindingDigest,
            expiresAt: approval.row.expiresAt.toISOString(),
            consumedAt: approval.row.consumedAt === null ? null : approval.row.consumedAt.toISOString(),
            invalidatedReason: approval.row.invalidatedReason,
            createdAt: approval.row.createdAt.toISOString(),
          },
    createdBy: view.createdBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toOperationDto(view: OperationView): OperationDto {
  const { row } = view;
  const result = RecordSchema.safeParse(row.result);
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    phase: row.phase,
    environmentId: row.environmentId,
    projectId: row.projectId,
    planId: row.planId,
    analysisId: row.analysisId,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    nextAttemptAt: row.nextAttemptAt === null ? null : row.nextAttemptAt.toISOString(),
    cancelRequestedAt: row.cancelRequestedAt === null ? null : row.cancelRequestedAt.toISOString(),
    failure:
      row.failureCode === null || row.failureClass === null
        ? null
        : { code: row.failureCode, class: row.failureClass, message: row.failureMessage ?? '' },
    result: result.success ? result.data : null,
    requestedBy: view.requestedBy,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt === null ? null : row.startedAt.toISOString(),
    finishedAt: row.finishedAt === null ? null : row.finishedAt.toISOString(),
  };
}
