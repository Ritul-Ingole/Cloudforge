import { z } from 'zod';
import { UuidSchema } from './common.js';

/**
 * Queue message that asks a worker to execute an operation. The outbox row payload is exactly this object.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#3-message-schema
 */
export const OperationExecuteMessageSchema = z.strictObject({
  messageType: z.literal('operation.execute'),
  schemaVersion: z.literal(1),
  operationId: UuidSchema,
  organizationId: UuidSchema,
  correlationId: UuidSchema,
});
export type OperationExecuteMessage = z.infer<typeof OperationExecuteMessageSchema>;
