/* eslint-disable no-restricted-properties -- queue is a leaf package and may not import config; this guard must read the raw env */
import { PurgeQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSqsQueue } from '../src/index.js';
import type { QueuePort } from '../src/index.js';

// Guard: never run against AWS. Only a local ElasticMQ endpoint is allowed.
const endpoint = process.env['QUEUE_ENDPOINT'];
const queueUrl = process.env['QUEUE_URL_OPERATIONS'];
const dlqUrl = process.env['QUEUE_URL_OPERATIONS_DLQ'];
const region = process.env['QUEUE_REGION'] ?? 'ap-south-1';

function assertLocal(): { endpoint: string; queueUrl: string; dlqUrl: string } {
  if (!endpoint)
    throw new Error('QUEUE_ENDPOINT is not set. The SQS integration tests only run against ElasticMQ.');
  const host = new URL(endpoint).hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(`QUEUE_ENDPOINT host "${host}" is not localhost or 127.0.0.1. Refusing to run.`);
  }
  if (!queueUrl || !dlqUrl) throw new Error('QUEUE_URL_OPERATIONS and QUEUE_URL_OPERATIONS_DLQ must be set.');
  return { endpoint, queueUrl, dlqUrl };
}

async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() >= deadline) return value;
    await new Promise((r) => setTimeout(r, 250));
  }
}

describe('sqs adapter against ElasticMQ', () => {
  let queue: QueuePort;
  let purge: () => Promise<void>;

  beforeAll(() => {
    const cfg = assertLocal();
    queue = createSqsQueue({ ...cfg, region });
    const sqs = new SQSClient({
      region,
      endpoint: cfg.endpoint,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    purge = async () => {
      await sqs.send(new PurgeQueueCommand({ QueueUrl: cfg.queueUrl }));
      await sqs.send(new PurgeQueueCommand({ QueueUrl: cfg.dlqUrl }));
    };
  });

  beforeEach(async () => {
    await purge();
  });

  it('ping resolves against the running queue', async () => {
    await expect(queue.ping()).resolves.toBeUndefined();
  });

  it('sends, receives and deletes a message', async () => {
    expect(await queue.send([{ id: 'm1', body: 'hello' }])).toEqual({ failedIds: [] });
    const got = await queue.receive(10, 1);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ body: 'hello', receiveCount: 1 });
    await queue.delete(got[0]?.receiptHandle ?? '');
    expect(await queue.receive(10, 1)).toEqual([]);
  });

  it('increments the receive count after the visibility is reset to 0', async () => {
    await queue.send([{ id: 'm1', body: 'again' }]);
    const [first] = await queue.receive(1, 1);
    expect(first?.receiveCount).toBe(1);
    await queue.extendVisibility(first?.receiptHandle ?? '', 0);
    const [second] = await queue.receive(1, 1);
    expect(second?.receiveCount).toBe(2);
    expect(second?.messageId).toBe(first?.messageId);
  });

  it('moves a message to the dlq after 5 receives and reports it in dlqDepth', async () => {
    await queue.send([{ id: 'm1', body: 'poison' }]);
    for (let i = 1; i <= 5; i += 1) {
      const [m] = await queue.receive(1, 1);
      expect(m?.receiveCount).toBe(i);
      await queue.extendVisibility(m?.receiptHandle ?? '', 0);
    }
    expect(await queue.receive(1, 1)).toEqual([]);
    const depth = await waitFor(
      () => queue.dlqDepth(),
      (d) => d >= 1,
    );
    expect(depth).toBe(1);
  });
});
