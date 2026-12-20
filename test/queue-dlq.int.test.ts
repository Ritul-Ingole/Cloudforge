import { randomUUID as newId, randomUUID } from 'node:crypto';
import { createSqsDlqAdmin, createSqsQueue } from '@cloudforge/queue';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runQueueDlq } from '../scripts/queue-dlq.js';
import type { DlqConfig } from '../scripts/queue-dlq.js';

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

// Guard: only the local ElasticMQ queues. Fails (does not skip) when the endpoint is missing or not local.
const endpoint = process.env['QUEUE_ENDPOINT'];
const region = process.env['QUEUE_REGION'] ?? 'ap-south-1';

function local(): string {
  if (!endpoint)
    throw new Error('QUEUE_ENDPOINT is not set. The queue:dlq tests only run against ElasticMQ.');
  const host = new URL(endpoint).hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(`QUEUE_ENDPOINT host "${host}" is not localhost or 127.0.0.1. Refusing to run.`);
  }
  return endpoint;
}

let config: DlqConfig;
let main: ReturnType<typeof createSqsQueue>;
let dlq: ReturnType<typeof createSqsQueue>;
let pair: Awaited<ReturnType<typeof createTestPair>> | undefined;
const admin = () =>
  createSqsDlqAdmin({
    endpoint: config.endpoint ?? '',
    region,
    queueUrl: config.operationsUrl,
    dlqUrl: config.dlqUrl,
  });

async function purgeBoth(): Promise<void> {
  await admin().purge();
  // The main queue is purged by redriving nothing: receive and delete what is there.
  for (;;) {
    const got = await main.receive(10, 0);
    if (got.length === 0) return;
    for (const m of got) await main.delete(m.receiptHandle);
  }
}

async function run(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runQueueDlq(argv, config, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

beforeAll(async () => {
  const endpointUrl = local();
  pair = await createTestPair(endpointUrl, region);
  config = { endpoint: endpointUrl, region, operationsUrl: pair.operationsUrl, dlqUrl: pair.dlqUrl };
  main = createSqsQueue({
    endpoint: config.endpoint ?? '',
    region,
    queueUrl: config.operationsUrl,
    dlqUrl: config.dlqUrl,
  });
  dlq = createSqsQueue({
    endpoint: config.endpoint ?? '',
    region,
    queueUrl: config.dlqUrl,
    dlqUrl: config.dlqUrl,
  });
});

afterAll(async () => {
  await pair?.cleanup();
});

beforeEach(async () => {
  await purgeBoth();
});

const body = (operationId: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ messageType: 'operation.execute', operationId, ...extra });

describe('pnpm queue:dlq against ElasticMQ', () => {
  it('list prints message ids, receive counts and operation ids, never bodies', async () => {
    const operationId = newId();
    await dlq.send([
      { id: 'a', body: body(operationId, { secret: 'SHOULD-NOT-BE-PRINTED' }) },
      { id: 'b', body: 'not json' },
    ]);
    const result = await run(['list']);
    expect(result.code).toBe(0);
    const text = result.out.join('\n');
    expect(text).toContain('messageId\treceiveCount\toperationId');
    expect(text).toContain(operationId);
    expect(text).toMatch(/\t1\t-/); // the unparseable body shows "-"
    expect(text).not.toContain('SHOULD-NOT-BE-PRINTED');
    expect(text).not.toContain('not json');
    expect(result.out).toHaveLength(3);
  });

  it('list says so when the dead-letter queue is empty', async () => {
    expect(await run(['list'])).toEqual({ code: 0, out: ['The dead-letter queue is empty.'], err: [] });
  });

  it('redrive without --yes changes nothing and exits 2', async () => {
    await dlq.send([{ id: 'a', body: body(newId()) }]);
    const result = await run(['redrive']);
    expect(result.code).toBe(2);
    expect(result.err[0]).toContain('would move every message');
    expect((await admin().list(10)).length).toBe(1);
    expect(await main.receive(10, 0)).toEqual([]);
  });

  it('redrive --yes moves every message to the operations queue and empties the dead-letter queue', async () => {
    const ids = [newId(), newId(), newId()];
    await dlq.send(ids.map((id, i) => ({ id: `m${String(i)}`, body: body(id) })));
    const result = await run(['redrive', '--yes']);
    expect(result).toEqual({ code: 0, out: ['Moved 3 message(s) back to the operations queue.'], err: [] });
    const moved: string[] = [];
    for (;;) {
      const got = await main.receive(10, 0);
      if (got.length === 0) break;
      moved.push(...got.map((m) => (JSON.parse(m.body) as { operationId: string }).operationId));
    }
    expect(moved.sort()).toEqual([...ids].sort());
    expect(await admin().list(10)).toEqual([]);
  });

  it('purge needs --yes, then empties the dead-letter queue', async () => {
    await dlq.send([{ id: 'a', body: body(newId()) }]);
    const refused = await run(['purge']);
    expect(refused.code).toBe(2);
    expect((await admin().list(10)).length).toBe(1);
    expect(await run(['purge', '--yes'])).toEqual({
      code: 0,
      out: ['Purged the dead-letter queue.'],
      err: [],
    });
    expect(await admin().list(10)).toEqual([]);
  });
});
