import { z } from 'zod';
import {
  DecimalStringSchema,
  EndpointSchema,
  IsoDateTimeSchema,
  PrincipalRefSchema,
  UuidSchema,
} from './common.js';
import {
  APPROVAL_STATUSES,
  COST_STATUSES,
  DELETE_REASONS,
  ENVIRONMENT_STATUSES,
  FAILURE_CLASSES,
  OPERATION_TYPES,
  PLAN_STATUSES,
  TARGET_KINDS,
} from './enums.js';

const id = UuidSchema;
const operationType = z.enum(OPERATION_TYPES);
const reason = z.string().nullable();

/**
 * One strict `data` schema per event type. Open string fields (`reason`, `failureCode`, `phase`)
 * may gain new values at any time.
 *
 * @see docs/specs/EVENTS.md#3-event-catalog
 */
export const EVENT_DATA_SCHEMAS = {
  'repository.connected': z.strictObject({
    repositoryId: id,
    provider: z.enum(['github', 'local_fixture']),
    fullName: z.string().min(1),
  }),
  'repository.disconnected': z.strictObject({ repositoryId: id }),
  'analysis.completed': z.strictObject({
    analysisId: id,
    projectId: id,
    status: z.enum(['succeeded', 'unsupported', 'failed']),
    componentCount: z.number().int().min(0),
    errorCode: z.string().nullable(),
  }),
  'environment.created': z.strictObject({
    environmentId: id,
    projectId: id,
    name: z.string().min(1),
    targetKind: z.enum(TARGET_KINDS),
    ref: z.strictObject({ type: z.enum(['branch', 'pull_request', 'commit']), name: z.string().min(1) }),
    expiresAt: IsoDateTimeSchema,
  }),
  'environment.status_changed': z.strictObject({
    environmentId: id,
    from: z.enum(ENVIRONMENT_STATUSES),
    to: z.enum(ENVIRONMENT_STATUSES),
    operationId: id.nullable(),
    reason,
  }),
  'environment.ready': z.strictObject({
    environmentId: id,
    planId: id,
    commitSha: z.string().min(1),
    endpoints: z.array(EndpointSchema),
  }),
  'environment.failed': z.strictObject({
    environmentId: id,
    operationId: id,
    failureCode: z.string().min(1),
  }),
  'environment.needs_intervention': z.strictObject({
    environmentId: id,
    operationId: id.nullable(),
    reason: z.string(),
  }),
  'environment.delete_requested': z.strictObject({
    environmentId: id,
    reason: z.enum(DELETE_REASONS),
    requestedBy: PrincipalRefSchema,
  }),
  'environment.deleted': z.strictObject({ environmentId: id }),
  'environment.expiry_extended': z.strictObject({
    environmentId: id,
    expiresAt: IsoDateTimeSchema,
    extensionCount: z.number().int().min(0),
  }),
  'environment.update_available': z.strictObject({ environmentId: id, latestCommitSha: z.string().min(1) }),
  'plan.created': z.strictObject({
    planId: id,
    environmentId: id,
    status: z.enum(PLAN_STATUSES),
    planDigest: z.string().nullable(),
    costStatus: z.enum(COST_STATUSES),
  }),
  'plan.status_changed': z.strictObject({
    planId: id,
    environmentId: id,
    from: z.enum(PLAN_STATUSES),
    to: z.enum(PLAN_STATUSES),
    reason,
  }),
  'plan.awaiting_approval': z.strictObject({
    planId: id,
    environmentId: id,
    executionPlanDigest: z.string().min(1),
    cost: z.strictObject({ hourlyUsd: DecimalStringSchema.nullable(), status: z.enum(COST_STATUSES) }),
  }),
  'approval.created': z.strictObject({
    approvalId: id,
    planId: id,
    environmentId: id,
    expiresAt: IsoDateTimeSchema,
    costCeilingUsdPerHour: DecimalStringSchema,
  }),
  'approval.status_changed': z.strictObject({
    approvalId: id,
    planId: id,
    from: z.enum(APPROVAL_STATUSES),
    to: z.enum(APPROVAL_STATUSES),
    reason,
  }),
  'operation.queued': z.strictObject({
    operationId: id,
    type: operationType,
    environmentId: id.nullable(),
    projectId: id.nullable(),
  }),
  'operation.started': z.strictObject({
    operationId: id,
    type: operationType,
    attempt: z.number().int().min(1),
  }),
  'operation.phase_changed': z.strictObject({
    operationId: id,
    type: operationType,
    phase: z.string().min(1),
  }),
  'operation.retry_scheduled': z.strictObject({
    operationId: id,
    type: operationType,
    nextAttemptAt: IsoDateTimeSchema,
    failureCode: z.string().min(1),
  }),
  'operation.succeeded': z.strictObject({ operationId: id, type: operationType }),
  'operation.failed': z.strictObject({
    operationId: id,
    type: operationType,
    failureCode: z.string().min(1),
    failureClass: z.enum(FAILURE_CLASSES),
  }),
  'operation.cancelled': z.strictObject({ operationId: id, type: operationType }),
  'operation.outcome_unknown': z.strictObject({ operationId: id, type: operationType }),
} as const;

export type EventType = keyof typeof EVENT_DATA_SCHEMAS;

/** All 25 stored event types, in catalog order. (`cloudforge.ping` is a webhook-only test event.) */
const EVENT_TYPE_LIST = Object.keys(EVENT_DATA_SCHEMAS) as [EventType, ...EventType[]];
export const EVENT_TYPES: readonly EventType[] = EVENT_TYPE_LIST;

/**
 * Envelope (schemaVersion 1) shared by SSE, the events API and webhooks.
 *
 * @see docs/specs/EVENTS.md#1-envelope-schemaversion-1
 */
export const EventEnvelopeSchema = z.strictObject({
  id: id,
  type: z.enum(EVENT_TYPE_LIST),
  schemaVersion: z.literal(1),
  source: z.literal('cloudforge'),
  organizationId: id,
  sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  subject: z.strictObject({
    kind: z.enum(['environment', 'plan', 'approval', 'operation', 'analysis', 'repository']),
    id: id,
  }),
  environmentId: id.nullable(),
  correlationId: id.nullable(),
  causationId: id.nullable(),
  occurredAt: IsoDateTimeSchema,
  data: z.json(),
});
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;
