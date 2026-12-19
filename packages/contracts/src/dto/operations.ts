import { z } from 'zod';
import { UuidSchema } from '../common.js';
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

/** `POST /operations/{operationId}/retry` answers 202 with the new operation. */
export const RetryOperationResponseSchema = z.strictObject({ operation: OperationDtoSchema });
export type RetryOperationResponse = z.infer<typeof RetryOperationResponseSchema>;
