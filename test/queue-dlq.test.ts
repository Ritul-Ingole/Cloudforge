import { describe, expect, it } from 'vitest';
import { runQueueDlq } from '../scripts/queue-dlq.js';
import type { DlqConfig } from '../scripts/queue-dlq.js';

const LOCAL_ONLY =
  'queue:dlq supports the local ElasticMQ queues only; AWS queues are operated through RUNBOOKS.md after CF-086';

const config = (endpoint: string | null): DlqConfig => ({
  endpoint,
  region: 'ap-south-1',
  operationsUrl: 'http://localhost:9324/000000000000/cloudforge-operations',
  dlqUrl: 'http://localhost:9324/000000000000/cloudforge-operations-dlq',
});

function run(argv: string[], endpoint: string | null) {
  const out: string[] = [];
  const err: string[] = [];
  const makeAdmin = () => {
    throw new Error('the admin must not be created');
  };
  return runQueueDlq(
    argv,
    config(endpoint),
    { out: (l) => out.push(l), err: (l) => err.push(l) },
    makeAdmin,
  ).then((code) => ({ code, out, err }));
}

describe('queue:dlq refusals', () => {
  it('refuses without QUEUE_ENDPOINT and prints the exact local-only message', async () => {
    for (const argv of [['list'], ['redrive', '--yes'], ['purge', '--yes']]) {
      expect(await run(argv, null)).toEqual({ code: 1, out: [], err: [LOCAL_ONLY] });
    }
  });

  it.each([
    'https://sqs.ap-south-1.amazonaws.com',
    'http://elasticmq.example.com:9324',
    'http://192.168.1.10:9324',
    'not a url',
  ])('refuses the endpoint %s', async (endpoint) => {
    const result = await run(['redrive', '--yes'], endpoint);
    expect(result.code).toBe(1);
    expect(result.err[0]).toContain('only localhost and 127.0.0.1');
    expect(result.err[0]).toContain(LOCAL_ONLY);
  });

  it('has no --aws flag: unknown flags and commands print the usage', async () => {
    for (const argv of [['list', '--aws'], ['redrive', '--yes', '--aws'], ['nope'], []]) {
      const result = await run(argv, 'http://localhost:9324');
      expect(result.code).toBe(1);
      expect(result.err[0]).toContain('Usage');
    }
  });
});
