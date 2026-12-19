import {
  DeleteMessageCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
} from '@aws-sdk/client-sqs';
import { isUuid } from '@cloudforge/core';
import { QueueError } from './port.js';
import type { SqsQueueConfig } from './port.js';
import { createSqsClient } from './sqs.js';

const BATCH = 10;

export type DlqMessage = { messageId: string; receiveCount: number; operationId: string | null };

/** The operation id in an `operation.execute` body; null when the body is not that message. */
function operationIdOf(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'object' && parsed !== null && 'operationId' in parsed) {
      const id = parsed.operationId;
      return typeof id === 'string' && isUuid(id) ? id : null;
    }
  } catch {
    // not JSON
  }
  return null;
}

/**
 * Operator-only dead-letter administration (`pnpm queue:dlq`); the worker and the API never use it.
 * Messages in the DLQ are only triggers, so moving them back is safe: the consumer checks the
 * operation state.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#2-queues
 */
export function createSqsDlqAdmin(cfg: SqsQueueConfig): {
  list(max: number): Promise<DlqMessage[]>;
  redriveAll(): Promise<number>;
  purge(): Promise<void>;
} {
  const client = createSqsClient(cfg);

  async function call<T>(action: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw new QueueError('QUEUE_UNAVAILABLE', `Dead-letter ${action} failed.`, { cause: err });
    }
  }

  const receive = (visibilitySeconds: number) =>
    call('receive', () =>
      client.send(
        new ReceiveMessageCommand({
          QueueUrl: cfg.dlqUrl,
          MaxNumberOfMessages: BATCH,
          VisibilityTimeout: visibilitySeconds,
          WaitTimeSeconds: 0,
          MessageSystemAttributeNames: ['ApproximateReceiveCount'],
        }),
      ),
    );

  return {
    /** Receives with visibility 0, so nothing is hidden from the next reader. Bodies are not returned. */
    async list(max) {
      const seen = new Map<string, DlqMessage>();
      while (seen.size < max) {
        const out = await receive(0);
        let added = 0;
        for (const m of out.Messages ?? []) {
          const id = m.MessageId ?? '';
          if (seen.has(id) || seen.size >= max) continue;
          seen.set(id, {
            messageId: id,
            receiveCount: Number.parseInt(m.Attributes?.['ApproximateReceiveCount'] ?? '1', 10),
            operationId: operationIdOf(m.Body ?? ''),
          });
          added += 1;
        }
        if (added === 0) break;
      }
      return [...seen.values()];
    },

    /** Moves every message back to the main queue (send, then delete). Stops at the first send failure. */
    async redriveAll() {
      let moved = 0;
      for (;;) {
        const out = await receive(30);
        const messages = out.Messages ?? [];
        if (messages.length === 0) return moved;
        const sent = await call('redrive', () =>
          client.send(
            new SendMessageBatchCommand({
              QueueUrl: cfg.queueUrl,
              Entries: messages.map((m, i) => ({ Id: String(i), MessageBody: m.Body ?? '' })),
            }),
          ),
        );
        const failed = new Set((sent.Failed ?? []).map((f) => f.Id));
        for (const [i, m] of messages.entries()) {
          if (failed.has(String(i))) continue;
          await call('delete', () =>
            client.send(new DeleteMessageCommand({ QueueUrl: cfg.dlqUrl, ReceiptHandle: m.ReceiptHandle })),
          );
          moved += 1;
        }
        if (failed.size > 0) throw new QueueError('QUEUE_UNAVAILABLE', 'The queue rejected some messages.');
      }
    },

    async purge() {
      await call('purge', () => client.send(new PurgeQueueCommand({ QueueUrl: cfg.dlqUrl })));
    },
  };
}
