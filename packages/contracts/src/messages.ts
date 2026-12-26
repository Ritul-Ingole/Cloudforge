import { z } from 'zod';
import { UuidSchema } from './common.js';

/** W3C `traceparent` (version 00): `00-<32 hex trace id>-<16 hex span id>-<2 hex flags>`. */
export const TRACEPARENT_PATTERN = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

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
  /** The request that queued the operation, so the worker span can link to it. Set by API-side callers only. */
  // A bad value is dropped: a trace link must never turn a message into a poison message.
  traceparent: z.string().regex(TRACEPARENT_PATTERN).optional().catch(undefined),
});
export type OperationExecuteMessage = z.infer<typeof OperationExecuteMessageSchema>;
