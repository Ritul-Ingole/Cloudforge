import { z } from 'zod';
import { IsoDateTimeSchema, UuidSchema } from '../common.js';
import { OPERATION_STATUSES, OPERATION_TYPES } from '../enums.js';
import { PageQuerySchema } from '../pagination.js';
import { OperationDtoSchema } from './plans.js';

/**
 * `GET /operations` query. `OperationDto` itself lives in `plans.ts` (CF-042) because
 * `preparePlan` returns it.
 *
 * @see docs/specs/API.md#10-operations-logs-and-streaming
 */
export const ListOperationsQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  environmentId: UuidSchema.optional(),
  projectId: UuidSchema.optional(),
  type: z.enum(OPERATION_TYPES).optional(),
  /** Repeated: `status=failed&status=outcome_unknown`. */
  status: z
    .union([z.enum(OPERATION_STATUSES), z.array(z.enum(OPERATION_STATUSES))])
    .optional()
    .transform((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v])),
});
export type ListOperationsQuery = z.infer<typeof ListOperationsQuerySchema>;

/**
 * One line of `GET /operations/{operationId}/logs`.
 *
 * @see docs/specs/API.md#10-operations-logs-and-streaming
 */
export const LogLineDtoSchema = z.strictObject({
  seq: z.number().int().min(1),
  ts: IsoDateTimeSchema,
  level: z.enum(['debug', 'info', 'warn', 'error']),
  phase: z.string().nullable(),
  attempt: z.number().int().min(1),
  message: z.string(),
});
export type LogLineDto = z.infer<typeof LogLineDtoSchema>;

/** `GET /operations/{operationId}/logs` query. */
export const ListOperationLogsQuerySchema = z.strictObject({
  afterSeq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  attempt: z.coerce.number().int().min(1).optional(),
});
export type ListOperationLogsQuery = z.infer<typeof ListOperationLogsQuerySchema>;

/** `GET /operations/{operationId}/logs` response. */
export const OperationLogsResponseSchema = z.strictObject({
  items: z.array(LogLineDtoSchema),
  nextAfterSeq: z.number().int().nullable(),
});
export type OperationLogsResponse = z.infer<typeof OperationLogsResponseSchema>;

/** `GET /stream` query. */
export const StreamQuerySchema = z.strictObject({ environmentId: UuidSchema.optional() });
export type StreamQuery = z.infer<typeof StreamQuerySchema>;

/** `POST /operations/{operationId}/retry` answers 202 with the new operation. */
export const RetryOperationResponseSchema = z.strictObject({ operation: OperationDtoSchema });
export type RetryOperationResponse = z.infer<typeof RetryOperationResponseSchema>;
