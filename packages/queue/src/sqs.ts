import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { QueueError } from './port.js';
import type { QueuePort, SqsQueueConfig } from './port.js';

const MAX_BATCH = 10;
const PING_TIMEOUT_MS = 2000;
// Non-secret static credentials for ElasticMQ, which ignores them (CONFIGURATION §1).
const LOCAL_CREDENTIALS = { accessKeyId: 'local', secretAccessKey: 'local' };

function unavailable(action: string, cause: unknown): QueueError {
  return new QueueError('QUEUE_UNAVAILABLE', `Queue ${action} failed.`, { cause });
}

/** SQS client for ElasticMQ (endpoint set, static local credentials) or AWS SQS (endpoint unset). */
export function createSqsClient(cfg: { endpoint?: string; region: string }): SQSClient {
  return new SQSClient({
    region: cfg.region,
    ...(cfg.endpoint ? { endpoint: cfg.endpoint, credentials: LOCAL_CREDENTIALS } : {}),
  });
}

/** SQS adapter. It works against ElasticMQ (endpoint set) and AWS SQS (endpoint unset). */
export function createSqsQueue(cfg: SqsQueueConfig): QueuePort {
  const client = createSqsClient(cfg);

  async function call<T>(action: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw unavailable(action, err);
    }
  }

  async function depthOf(url: string, signal?: AbortSignal): Promise<number> {
    const out = await client.send(
      new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['ApproximateNumberOfMessages'] }),
      signal ? { abortSignal: signal } : undefined,
    );
    return Number.parseInt(out.Attributes?.['ApproximateNumberOfMessages'] ?? '0', 10);
  }

  return {
    async send(messages) {
      if (messages.length > MAX_BATCH) {
        throw new QueueError('QUEUE_BATCH_TOO_LARGE', `A batch holds at most ${String(MAX_BATCH)} messages.`);
      }
      if (messages.length === 0) return { failedIds: [] };
      const out = await call('send', () =>
        client.send(
          new SendMessageBatchCommand({
            QueueUrl: cfg.queueUrl,
            Entries: messages.map((m) => ({
              Id: m.id,
              MessageBody: m.body,
              ...(m.delaySeconds === undefined ? {} : { DelaySeconds: m.delaySeconds }),
            })),
          }),
        ),
      );
      const failed = new Set((out.Failed ?? []).map((f) => f.Id));
      return { failedIds: messages.filter((m) => failed.has(m.id)).map((m) => m.id) };
    },

    async receive(max, waitSeconds) {
      const out = await call('receive', () =>
        client.send(
          new ReceiveMessageCommand({
            QueueUrl: cfg.queueUrl,
            MaxNumberOfMessages: Math.min(MAX_BATCH, Math.max(1, Math.trunc(max))),
            WaitTimeSeconds: waitSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
          }),
        ),
      );
      return (out.Messages ?? []).map((m) => ({
        messageId: m.MessageId ?? '',
        receiptHandle: m.ReceiptHandle ?? '',
        body: m.Body ?? '',
        receiveCount: Number.parseInt(m.Attributes?.['ApproximateReceiveCount'] ?? '1', 10),
      }));
    },

    async extendVisibility(receiptHandle, seconds) {
      await call('extendVisibility', () =>
        client.send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: cfg.queueUrl,
            ReceiptHandle: receiptHandle,
            VisibilityTimeout: seconds,
          }),
        ),
      );
    },

    async delete(receiptHandle) {
      await call('delete', () =>
        client.send(new DeleteMessageCommand({ QueueUrl: cfg.queueUrl, ReceiptHandle: receiptHandle })),
      );
    },

    dlqDepth: () => call('dlqDepth', () => depthOf(cfg.dlqUrl)),

    async ping() {
      await call('ping', () => depthOf(cfg.queueUrl, AbortSignal.timeout(PING_TIMEOUT_MS)));
    },
  };
}
