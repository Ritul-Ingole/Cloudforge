import { z } from 'zod';
import { DecimalStringSchema, IsoDateTimeSchema, PrincipalRefSchema, UuidSchema } from '../common.js';
import {
  APPROVAL_STATUSES,
  COST_STATUSES,
  FAILURE_CLASSES,
  OPERATION_STATUSES,
  OPERATION_TYPES,
  PLAN_STATUSES,
} from '../enums.js';
import { PageQuerySchema } from '../pagination.js';

/** @see docs/specs/API.md#9-plans-and-approvals */
export const CreatePlanRequestSchema = z.strictObject({
  specRevisionId: UuidSchema.optional(),
  commitSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/, 'must be 40 lowercase hex characters')
    .optional(),
  planningProfile: z.enum(['minimal-cost', 'balanced']).optional(),
  prepare: z.boolean().default(true),
});
export type CreatePlanRequest = z.infer<typeof CreatePlanRequestSchema>;

export const PlanCostSchema = z.strictObject({
  hourlyUsd: DecimalStringSchema.nullable(),
  status: z.enum(COST_STATUSES),
});

export const PlanSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  status: z.enum(PLAN_STATUSES),
  statusReason: z.string().nullable(),
  action: z.enum(['create', 'update']),
  commitSha: z.string(),
  planningProfile: z.string(),
  planDigest: z.string().nullable(),
  cost: PlanCostSchema,
  createdAt: IsoDateTimeSchema,
});
export type PlanSummaryDto = z.infer<typeof PlanSummaryDtoSchema>;

/**
 * Loose on purpose: contracts may not import the compiler. The document is checked only for
 * `documentVersion` and `status`; the real type is `PlanDocument` in `@cloudforge/compiler`.
 */
export const PlanDocumentDtoSchema = z.looseObject({
  documentVersion: z.literal(1),
  status: z.enum(['feasible', 'infeasible', 'rejected']),
});

export const ExecutionPlanDtoSchema = z.strictObject({
  id: UuidSchema,
  status: z.enum(['accepted', 'rejected']),
  executionPlanDigest: z.string(),
  changeSummary: z.record(z.string(), z.unknown()),
  conformance: z.record(z.string(), z.unknown()),
  policyResult: z.array(z.record(z.string(), z.unknown())),
  imageDigests: z.record(z.string(), z.string()),
  createdAt: IsoDateTimeSchema,
  expiresAt: IsoDateTimeSchema,
});
export type ExecutionPlanDto = z.infer<typeof ExecutionPlanDtoSchema>;

export const ApprovalDtoSchema = z.strictObject({
  id: UuidSchema,
  planId: UuidSchema,
  executionPlanId: UuidSchema,
  status: z.enum(APPROVAL_STATUSES),
  approver: PrincipalRefSchema,
  costCeilingUsdPerHour: DecimalStringSchema,
  bindingDigest: z.string(),
  expiresAt: IsoDateTimeSchema,
  consumedAt: IsoDateTimeSchema.nullable(),
  invalidatedReason: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type ApprovalDto = z.infer<typeof ApprovalDtoSchema>;

export const PlanDtoSchema = PlanSummaryDtoSchema.extend({
  environmentId: UuidSchema,
  specRevisionId: UuidSchema,
  versions: z.strictObject({
    compiler: z.string(),
    catalog: z.string(),
    policy: z.string(),
    pricing: z.string(),
  }),
  document: PlanDocumentDtoSchema,
  executionPlan: ExecutionPlanDtoSchema.nullable(),
  activeApproval: ApprovalDtoSchema.nullable(),
  createdBy: PrincipalRefSchema,
  updatedAt: IsoDateTimeSchema,
});
export type PlanDto = z.infer<typeof PlanDtoSchema>;

export const ListPlansQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  sort: z.literal('-createdAt').optional(),
});
export type ListPlansQuery = z.infer<typeof ListPlansQuerySchema>;

/**
 * An operation as the API returns it. Created here because `preparePlan` answers with one; the
 * operations endpoints (later tasks) reuse it.
 *
 * @see docs/specs/API.md#10-operations-logs-and-streaming
 */
export const OperationDtoSchema = z.strictObject({
  id: UuidSchema,
  type: z.enum(OPERATION_TYPES),
  status: z.enum(OPERATION_STATUSES),
  phase: z.string().nullable(),
  environmentId: UuidSchema.nullable(),
  projectId: UuidSchema.nullable(),
  planId: UuidSchema.nullable(),
  analysisId: UuidSchema.nullable(),
  attemptCount: z.number().int(),
  maxAttempts: z.number().int(),
  nextAttemptAt: IsoDateTimeSchema.nullable(),
  cancelRequestedAt: IsoDateTimeSchema.nullable(),
  failure: z
    .strictObject({ code: z.string(), class: z.enum(FAILURE_CLASSES), message: z.string() })
    .nullable(),
  result: z.record(z.string(), z.unknown()).nullable(),
  requestedBy: PrincipalRefSchema,
  reason: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
  startedAt: IsoDateTimeSchema.nullable(),
  finishedAt: IsoDateTimeSchema.nullable(),
});
export type OperationDto = z.infer<typeof OperationDtoSchema>;

export const PreparePlanResponseSchema = z.strictObject({
  plan: PlanDtoSchema,
  operation: OperationDtoSchema,
});
export type PreparePlanResponse = z.infer<typeof PreparePlanResponseSchema>;

/**
 * Body of `approvePlan`. The ceiling has at most 6 integer digits so it fits the `Decimal(12,6)` column.
 *
 * @see docs/specs/API.md#9-plans-and-approvals
 */
export const ApprovePlanRequestSchema = z.strictObject({
  executionPlanDigest: z.string().regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hex characters'),
  acknowledgedCostUsdPerHour: z.string().regex(/^\d{1,6}(\.\d{1,6})?$/, 'must be a decimal string'),
  acknowledgeUnknownCost: z.boolean().optional(),
  expiresInMinutes: z.number().int().min(5).max(1440).optional(),
  applyImmediately: z.boolean().default(true),
  comment: z
    .string()
    .max(500)
    .refine((text) => !text.includes('\u0000'), 'must not contain NUL characters')
    .optional(),
});
export type ApprovePlanRequest = z.infer<typeof ApprovePlanRequestSchema>;

export const ApprovePlanResponseSchema = z.strictObject({
  approval: ApprovalDtoSchema,
  operation: OperationDtoSchema.nullable(),
});
export type ApprovePlanResponse = z.infer<typeof ApprovePlanResponseSchema>;

/** `POST /plans/{planId}/apply` answers 202 with the apply operation. */
export const ApplyPlanResponseSchema = z.strictObject({ operation: OperationDtoSchema });
export type ApplyPlanResponse = z.infer<typeof ApplyPlanResponseSchema>;
