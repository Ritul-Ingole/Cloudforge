import { describe, expect, it } from 'vitest';
import { createSqsQueue, QueueError } from '../src/index.js';

// Port 1 refuses connections at once, so these tests need no queue and make no AWS call.
const queue = createSqsQueue({
  endpoint: 'http://127.0.0.1:1',
  region: 'ap-south-1',
  queueUrl: 'http://127.0.0.1:1/000000000000/q',
  dlqUrl: 'http://127.0.0.1:1/000000000000/dlq',
});

describe('sqs adapter without a server', () => {
  it('rejects a batch of more than 10 before any call', async () => {
    const batch = Array.from({ length: 11 }, (_, i) => ({ id: `m${String(i)}`, body: 'x' }));
    await expect(queue.send(batch)).rejects.toMatchObject({ code: 'QUEUE_BATCH_TOO_LARGE' });
  });

  it('returns no failures for an empty batch without calling SQS', async () => {
    expect(await queue.send([])).toEqual({ failedIds: [] });
  });

  it('maps a network failure to QUEUE_UNAVAILABLE and keeps the cause', async () => {
    const err = await queue.ping().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QueueError);
    expect(err).toMatchObject({ code: 'QUEUE_UNAVAILABLE' });
    expect((err as QueueError).cause).toBeDefined();
  });
});
