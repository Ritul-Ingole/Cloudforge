/* eslint-disable no-restricted-properties -- queue is a leaf package and may not import config; this guard must read the raw env */
import { randomUUID } from 'node:crypto';
import { PurgeQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSqsQueue } from '../src/index.js';
import type { QueuePort } from '../src/index.js';

// Guard: never run against AWS. Only a local ElasticMQ endpoint is allowed.
const endpoint = process.env['QUEUE_ENDPOINT'];
const region = process.env['QUEUE_REGION'] ?? 'ap-south-1';

function assertLocal(): string {
  if (!endpoint)
    throw new Error('QUEUE_ENDPOINT is not set. The SQS integration tests only run against ElasticMQ.');
  const host = new URL(endpoint).hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(`QUEUE_ENDPOINT host "${host}" is not localhost or 127.0.0.1. Refusing to run.`);
  }
  return endpoint;
}

/**
 * A queue pair of its own for one test file: `cf-test-<id>` and its dead-letter queue, with the dev attributes
 * (visibility 60 s, receive wait 20 s, redrive after 5 receives). Created and deleted through the ElasticMQ query
 * API, so the test files never share a queue. Only a local endpoint reaches this code (the caller checks it).
 */
async function createTestPair(
  endpoint: string,
  region: string,
): Promise<{ operationsUrl: string; dlqUrl: string; cleanup(): Promise<void> }> {
  const name = `cf-test-${randomUUID().slice(0, 8)}`;
  const dlqName = `${name}-dlq`;
  const call = async (params: Record<string, string>, target = endpoint): Promise<string> => {
    const res = await fetch(target, { method: 'POST', body: new URLSearchParams(params) });
    const text = await res.text();
    if (!res.ok)
      throw new Error(`ElasticMQ ${params['Action'] ?? ''} failed with HTTP ${String(res.status)}`);
    return text;
  };
  const attrs = (pairs: [string, string][]): Record<string, string> =>
    Object.fromEntries(
      pairs.flatMap(([k, v], i) => [
        [`Attribute.${String(i + 1)}.Name`, k],
        [`Attribute.${String(i + 1)}.Value`, v],
      ]),
    );
  const urlOf = (xml: string): string => {
    const m = /<QueueUrl>(.*?)<\/QueueUrl>/.exec(xml);
    if (m?.[1] === undefined) throw new Error('ElasticMQ did not return a queue URL');
    return m[1];
  };
  const base: [string, string][] = [
    ['VisibilityTimeout', '60'],
    ['ReceiveMessageWaitTimeSeconds', '20'],
  ];
  const dlqUrl = urlOf(await call({ Action: 'CreateQueue', QueueName: dlqName, ...attrs(base) }));
  const redrive = JSON.stringify({
    deadLetterTargetArn: `arn:aws:sqs:${region}:000000000000:${dlqName}`,
    maxReceiveCount: 5,
  });
  const operationsUrl = urlOf(
    await call({ Action: 'CreateQueue', QueueName: name, ...attrs([...base, ['RedrivePolicy', redrive]]) }),
  );
  return {
    operationsUrl,
    dlqUrl,
    async cleanup() {
      await call({ Action: 'DeleteQueue' }, operationsUrl);
      await call({ Action: 'DeleteQueue' }, dlqUrl);
    },
  };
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
  let pair: Awaited<ReturnType<typeof createTestPair>> | undefined;

  beforeAll(async () => {
    const local = assertLocal();
    pair = await createTestPair(local, region);
    queue = createSqsQueue({ endpoint: local, region, queueUrl: pair.operationsUrl, dlqUrl: pair.dlqUrl });
    const sqs = new SQSClient({
      region,
      endpoint: local,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    purge = async () => {
      const own = pair;
      if (own === undefined) throw new Error('the test queues were not created');
      await sqs.send(new PurgeQueueCommand({ QueueUrl: own.operationsUrl }));
      await sqs.send(new PurgeQueueCommand({ QueueUrl: own.dlqUrl }));
    };
  });

  afterAll(async () => {
    await pair?.cleanup();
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
