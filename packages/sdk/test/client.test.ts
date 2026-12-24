import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDEMPOTENT_OPERATIONS, READ_OPERATIONS, createCloudForgeClient } from '../src/client.js';
import { CloudForgeApiError } from '../src/index.js';

type OpenApiDoc = {
  paths: Record<
    string,
    Record<string, { 'x-cloudforge-idempotent': boolean; parameters: { name: string }[] }>
  >;
};
const doc = JSON.parse(
  readFileSync(new URL('../../../apps/api/openapi/openapi.json', import.meta.url), 'utf8'),
) as OpenApiDoc;

// Built at run time so no key-looking literal sits in the source.
const API_KEY = ['cfk', 'unit', 'z'.repeat(16)].join('_');
const ORG = 'org-1';
const ENV = 'env-1';
const PLAN = 'plan-1';
const OP = 'op-1';

type Seen = { method: string; path: string; search: string; headers: Headers; body: string };

function harness(answer: (seen: Seen, n: number) => Response | Error = () => json(200, {})) {
  const seen: Seen[] = [];
  const fakeFetch = (async (input: Request) => {
    const url = new URL(input.url);
    const entry: Seen = {
      method: input.method,
      path: url.pathname,
      search: url.search,
      headers: input.headers,
      body: await input.text(),
    };
    seen.push(entry);
    const res = answer(entry, seen.length);
    if (res instanceof Error) throw res;
    return res;
  }) as unknown as typeof fetch;
  const client = createCloudForgeClient({ baseUrl: 'http://api.test', apiKey: API_KEY, fetch: fakeFetch });
  return { client, seen };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const createBody = { projectId: 'p', name: 'n', specId: 's', ref: { type: 'branch' as const, name: 'main' } };

/** Every SDK call once, with the operation key it is expected to hit. */
const calls = (c: ReturnType<typeof harness>['client']): [string, () => Promise<unknown>][] => [
  ['POST /v1/orgs/{orgId}/environments', () => c.environments.create(ORG, createBody)],
  ['GET /v1/orgs/{orgId}/environments/{envId}', () => c.environments.get(ORG, ENV)],
  ['GET /v1/orgs/{orgId}/environments', () => c.environments.list(ORG)],
  ['DELETE /v1/orgs/{orgId}/environments/{envId}', () => c.environments.delete(ORG, ENV)],
  ['GET /v1/orgs/{orgId}/environments/{envId}/events', () => c.environments.events(ORG, ENV)],
  ['POST /v1/orgs/{orgId}/environments/{envId}/plans', () => c.plans.create(ORG, ENV, { prepare: true })],
  ['GET /v1/orgs/{orgId}/plans/{planId}', () => c.plans.get(ORG, PLAN)],
  [
    'POST /v1/orgs/{orgId}/plans/{planId}/approvals',
    () =>
      c.plans.approve(ORG, PLAN, {
        executionPlanDigest: 'd',
        acknowledgedCostUsdPerHour: '1',
        applyImmediately: true,
      }),
  ],
  ['GET /v1/orgs/{orgId}/operations/{operationId}', () => c.operations.get(ORG, OP)],
];

const template = (method: string, path: string): string =>
  `${method} ${path.replace(ORG, '{orgId}').replace(ENV, '{envId}').replace(PLAN, '{planId}').replace(OP, '{operationId}')}`;

afterEach(() => {
  vi.useRealTimers();
});

describe('operation lists match the OpenAPI document', () => {
  it('every SDK operation is in openapi.json and its idempotent flag equals the list it is in', () => {
    const idem = new Set<string>(IDEMPOTENT_OPERATIONS);
    for (const op of [...IDEMPOTENT_OPERATIONS, ...READ_OPERATIONS]) {
      const [method, path] = op.split(' ') as [string, string];
      const entry = doc.paths[path]?.[method.toLowerCase()];
      expect(entry, `${op} is not in openapi.json`).toBeDefined();
      expect(entry?.['x-cloudforge-idempotent'], op).toBe(idem.has(op));
      const hasHeader = entry?.parameters.some((p) => p.name === 'Idempotency-Key') ?? false;
      expect(hasHeader, `${op} Idempotency-Key parameter`).toBe(idem.has(op));
    }
  });

  it('the SDK methods call exactly the listed operations', async () => {
    const { client, seen } = harness();
    for (const [, run] of calls(client)) await run();
    const got = seen.map((s) => template(s.method, s.path)).sort();
    expect(got).toEqual([...IDEMPOTENT_OPERATIONS, ...READ_OPERATIONS].sort());
  });
});

describe('T-EVT-04 requests', () => {
  it('sends Authorization and User-Agent on every call', async () => {
    const { client, seen } = harness();
    await client.environments.get(ORG, ENV);
    expect(seen[0]?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(seen[0]?.headers.get('user-agent')).toMatch(/^cloudforge-sdk\//);
  });

  it('sends Idempotency-Key on idempotent operations only', async () => {
    const { client, seen } = harness();
    const idem = new Set<string>(IDEMPOTENT_OPERATIONS);
    for (const [, run] of calls(client)) await run();
    for (const s of seen) {
      const has = s.headers.get('idempotency-key') !== null;
      expect(has, template(s.method, s.path)).toBe(idem.has(template(s.method, s.path)));
    }
  });

  it('makes a new key per call and lets a caller key win', async () => {
    const { client, seen } = harness();
    await client.environments.create(ORG, createBody);
    await client.environments.create(ORG, createBody);
    await client.environments.create(ORG, createBody, { idempotencyKey: 'caller-key' });
    const keys = seen.map((s) => s.headers.get('idempotency-key'));
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe('caller-key');
  });

  it('sends the same key and body again on every retry', async () => {
    const { client, seen } = harness((_s, n) =>
      n < 3 ? json(503, {}, { 'Retry-After': '0' }) : json(201, { id: 'e' }),
    );
    await client.environments.create(ORG, createBody);
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((s) => s.headers.get('idempotency-key'))).size).toBe(1);
    expect(new Set(seen.map((s) => s.body)).size).toBe(1);
  });

  it('passes list filters and afterSeq as query parameters', async () => {
    const { client, seen } = harness();
    await client.environments.list(ORG, { limit: 5, projectId: 'p1' });
    await client.environments.events(ORG, ENV, 42);
    expect(seen[0]?.search).toContain('limit=5');
    expect(seen[0]?.search).toContain('projectId=p1');
    expect(seen[1]?.search).toContain('afterSeq=42');
  });
});

describe('T-EVT-04 errors', () => {
  const envelope = {
    error: {
      code: 'ENVIRONMENT_BUSY',
      message: 'busy',
      requestId: 'req-9',
      details: [{ code: 'x', message: 'y' }],
    },
  };

  it('maps the error envelope to CloudForgeApiError', async () => {
    const { client } = harness(() => json(409, envelope));
    const err = await client.environments.get(ORG, ENV).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudForgeApiError);
    expect(err).toMatchObject({ status: 409, code: 'ENVIRONMENT_BUSY', requestId: 'req-9', message: 'busy' });
    expect((err as CloudForgeApiError).details).toHaveLength(1);
  });

  it('does not retry 422 and 409', async () => {
    for (const status of [409, 422]) {
      const { client, seen } = harness(() => json(status, envelope));
      await client.environments.create(ORG, createBody).catch(() => undefined);
      expect(seen).toHaveLength(1);
    }
  });

  it('turns a proxy HTML body into HTTP_<status> with the request id header or an empty id', async () => {
    const html = (headers: Record<string, string>) =>
      new Response('<html>Bad gateway</html>', {
        status: 502,
        headers: { 'content-type': 'text/html', ...headers },
      });
    const a = harness(() => html({ 'x-request-id': 'req-77' }));
    const errA = await a.client.environments.get(ORG, ENV).catch((e: unknown) => e);
    expect(errA).toMatchObject({ status: 502, code: 'HTTP_502', requestId: 'req-77' });
    const b = harness(() => html({}));
    const errB = await b.client.environments.get(ORG, ENV).catch((e: unknown) => e);
    expect(errB).toMatchObject({ status: 502, code: 'HTTP_502', requestId: '' });
  });

  it('throws NETWORK_ERROR (status 0) after 3 retries and keeps the key out of the message', async () => {
    vi.useFakeTimers();
    const { client, seen } = harness(() => new TypeError(`failed to reach ${API_KEY}`));
    const pending = client.environments.get(ORG, ENV).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    const err = (await pending) as CloudForgeApiError;
    expect(seen).toHaveLength(4);
    expect(err).toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
    expect(JSON.stringify({ m: err.message, s: err.stack, c: err.code })).not.toContain(API_KEY);
  });

  it('never puts the API key in any error message', async () => {
    const { client } = harness(() => json(500, { oops: true }));
    const err = (await client.environments.get(ORG, ENV).catch((e: unknown) => e)) as CloudForgeApiError;
    expect(err.message).not.toContain(API_KEY);
  });
});

describe('T-EVT-04 operations.waitForTerminal', () => {
  it('polls GET /operations/{id} until the status is terminal', async () => {
    const statuses = ['queued', 'running', 'succeeded'];
    const { client, seen } = harness((_s, n) => json(200, { id: OP, status: statuses[n - 1] }));
    const got = await client.operations.waitForTerminal(ORG, OP, { pollMs: 1 });
    expect(got.status).toBe('succeeded');
    expect(seen).toHaveLength(3);
  });

  it('throws CLIENT_TIMEOUT with status 0 when the operation never finishes', async () => {
    const { client } = harness(() => json(200, { id: OP, status: 'running' }));
    const err = await client.operations
      .waitForTerminal(ORG, OP, { pollMs: 5, timeoutMs: 30 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 0, code: 'CLIENT_TIMEOUT' });
  });
});
