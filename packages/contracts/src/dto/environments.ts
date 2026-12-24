import { z } from 'zod';
import {
  DecimalStringSchema,
  DnsLabelSchema,
  EndpointSchema,
  IsoDateTimeSchema,
  PrincipalRefSchema,
  UuidSchema,
} from '../common.js';
import { COST_STATUSES, DELETE_REASONS, ENVIRONMENT_STATUSES, TARGET_KINDS } from '../enums.js';
import { EventEnvelopeSchema } from '../events.js';
import { PageQuerySchema } from '../pagination.js';
import { OperationDtoSchema } from './plans.js';

/** @see docs/specs/API.md#8-environments */
export const EnvironmentRefSchema = z.strictObject({
  type: z.enum(['branch', 'pull_request', 'commit']),
  name: z.string().min(1).max(255),
});

export const CreateEnvironmentRequestSchema = z.strictObject({
  projectId: UuidSchema,
  name: DnsLabelSchema,
  specId: UuidSchema,
  specRevision: z.number().int().min(1).optional(),
  ref: EnvironmentRefSchema,
});
export type CreateEnvironmentRequest = z.infer<typeof CreateEnvironmentRequestSchema>;

export const EnvironmentDtoSchema = z.strictObject({
  id: UuidSchema,
  projectId: UuidSchema,
  name: z.string(),
  status: z.enum(ENVIRONMENT_STATUSES),
  statusLabel: z.string(),
  target: z.strictObject({ id: UuidSchema, name: z.string(), kind: z.enum(TARGET_KINDS) }),
  spec: z.strictObject({ id: UuidSchema, name: z.string() }),
  ref: z.strictObject({
    type: z.enum(['branch', 'pull_request', 'commit']),
    name: z.string(),
    pullRequestNumber: z.number().int().nullable(),
  }),
  currentCommitSha: z.string().nullable(),
  latestCommitSha: z.string().nullable(),
  updateAvailable: z.boolean(),
  ttlHours: z.number().int(),
  expiresAt: IsoDateTimeSchema,
  extensionCount: z.number().int(),
  endpoints: z.array(EndpointSchema),
  activeOperationId: UuidSchema.nullable(),
  openPlanId: UuidSchema.nullable(),
  lastAppliedPlanId: UuidSchema.nullable(),
  deleteRequestedAt: IsoDateTimeSchema.nullable(),
  deleteReason: z.enum(DELETE_REASONS).nullable(),
  needsInterventionReason: z.string().nullable(),
  cost: z
    .strictObject({ hourlyUsd: DecimalStringSchema.nullable(), status: z.enum(COST_STATUSES) })
    .nullable(),
  version: z.number().int(),
  createdBy: PrincipalRefSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  deletedAt: IsoDateTimeSchema.nullable(),
});
export type EnvironmentDto = z.infer<typeof EnvironmentDtoSchema>;

export const ListEnvironmentsQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  projectId: UuidSchema.optional(),
  /** Repeated: `status=ready&status=failed`. */
  status: z
    .union([z.enum(ENVIRONMENT_STATUSES), z.array(z.enum(ENVIRONMENT_STATUSES))])
    .optional()
    .transform((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v])),
  targetId: UuidSchema.optional(),
  q: z.string().min(1).max(32).optional(),
  includeDeleted: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  sort: z.enum(['-createdAt', 'name', 'expiresAt']).default('-createdAt'),
});
export type ListEnvironmentsQuery = z.infer<typeof ListEnvironmentsQuerySchema>;

export const ResourceDtoSchema = z.strictObject({
  address: z.string(),
  resourceType: z.string(),
  component: z.string().nullable(),
  status: z.enum(['planned', 'present', 'absent', 'unknown', 'orphaned']),
  providerId: z.string().nullable(),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  lastObservedAt: IsoDateTimeSchema.nullable(),
});
export type ResourceDto = z.infer<typeof ResourceDtoSchema>;

export const ListEnvironmentEventsQuerySchema = z.strictObject({
  afterSeq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type ListEnvironmentEventsQuery = z.infer<typeof ListEnvironmentEventsQuerySchema>;

export const EnvironmentEventsDtoSchema = z.strictObject({
  items: z.array(EventEnvelopeSchema),
  nextAfterSeq: z.number().int().nullable(),
});
export type EnvironmentEventsDto = z.infer<typeof EnvironmentEventsDtoSchema>;

/** `DELETE /environments/{envId}` answers 202. `operation` is null when no work was needed. */
export const DeleteEnvironmentResponseSchema = z.strictObject({
  environment: EnvironmentDtoSchema,
  operation: OperationDtoSchema.nullable(),
});
export type DeleteEnvironmentResponse = z.infer<typeof DeleteEnvironmentResponseSchema>;

/** `POST /environments/{envId}/force-destroy` answers 202 with the destroy operation. */
export const ForceDestroyEnvironmentResponseSchema = z.strictObject({
  environment: EnvironmentDtoSchema,
  operation: OperationDtoSchema,
});
export type ForceDestroyEnvironmentResponse = z.infer<typeof ForceDestroyEnvironmentResponseSchema>;

/** `POST /environments/{envId}/reconcile` answers 202 with the reconcile operation. */
export const ReconcileEnvironmentResponseSchema = z.strictObject({ operation: OperationDtoSchema });
export type ReconcileEnvironmentResponse = z.infer<typeof ReconcileEnvironmentResponseSchema>;
