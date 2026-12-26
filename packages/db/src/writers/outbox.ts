import { OperationExecuteMessageSchema, TRACEPARENT_PATTERN } from '@cloudforge/contracts';
import { AppError, newId } from '@cloudforge/core';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

/** Topic of outbox rows that ask a worker to execute an operation. The relay maps it to a queue. */
export const OUTBOX_TOPIC_OPERATIONS = 'operations';

/**
 * Writes an `operation.execute` message to the outbox inside the caller's transaction. The row
 * payload is exactly the message (QUEUE_AND_WORKER section 3).
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#3-message-schema
 */
export async function enqueueOutbox(
  tx: TxDb,
  m: {
    organizationId: string;
    operationId: string;
    correlationId: string;
    availableAt?: Date;
    /** The W3C `traceparent` of the request that queues the operation. Only API-side callers set it. */
    traceparent?: string | null;
  },
): Promise<void> {
  const parsed = OperationExecuteMessageSchema.safeParse({
    messageType: 'operation.execute',
    schemaVersion: 1,
    operationId: m.operationId,
    organizationId: m.organizationId,
    correlationId: m.correlationId,
    // A trace link is never worth failing the write for: a value that is not a traceparent is left out.
    ...(m.traceparent != null && TRACEPARENT_PATTERN.test(m.traceparent)
      ? { traceparent: m.traceparent }
      : {}),
  });
  if (!parsed.success) {
    throw new AppError('INTERNAL', 'Outbox message is invalid', {
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('/'),
        code: 'outbox_message_invalid',
        message: issue.code,
      })),
    });
  }
  await clientOf(tx).outboxMessage.create({
    data: {
      id: newId(),
      organizationId: m.organizationId,
      topic: OUTBOX_TOPIC_OPERATIONS,
      messageType: parsed.data.messageType,
      payload: parsed.data,
      ...(m.availableAt === undefined ? {} : { availableAt: m.availableAt }),
    },
  });
}
