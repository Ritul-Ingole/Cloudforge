import { describe, expect, it } from 'vitest';
import { ApiError, createApiClient } from '../src/index.js';

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : input.toString(), init: init ?? {} });
    return Promise.resolve(respond());
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const org = {
  id: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10',
  slug: 'acme',
  name: 'Acme',
  role: 'owner',
  createdAt: '2027-01-05T10:22:31.123Z',
};

function headersOf(call: Call | undefined): Headers {
  return new Headers(call?.init.headers);
}

describe('createApiClient requests', () => {
  it('sends cookies and no CSRF header on GET', async () => {
    const f = fakeFetch(() => json([org]));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    await client.listMyOrganizations();
    expect(f.calls[0]?.url).toBe('http://api.test/v1/orgs');
    expect(f.calls[0]?.init.credentials).toBe('include');
    expect(headersOf(f.calls[0]).has('x-csrf-token')).toBe(false);
  });

  it('sends the current CSRF token on every unsafe method', async () => {
    let token: string | null = 'first';
    const f = fakeFetch(() => json({}));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => token,
      fetchImpl: f.fetchImpl,
    });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) await client.request(method, '/v1/x');
    expect(f.calls.map((c) => headersOf(c).get('x-csrf-token'))).toEqual([
      'first',
      'first',
      'first',
      'first',
    ]);
    token = 'second';
    await client.request('POST', '/v1/x');
    expect(headersOf(f.calls[4]).get('x-csrf-token')).toBe('second');
  });

  it('omits the CSRF header when there is no token yet (sign-in)', async () => {
    const f = fakeFetch(() => json({}));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => null,
      fetchImpl: f.fetchImpl,
    });
    await client.request('POST', '/v1/auth/dev-login', { body: { email: 'a@b.test' } });
    expect(headersOf(f.calls[0]).has('x-csrf-token')).toBe(false);
    expect(headersOf(f.calls[0]).get('content-type')).toBe('application/json');
  });

  it('sends a new Idempotency-Key per idempotent call and none otherwise', async () => {
    const f = fakeFetch(() => json(org, 201));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 't',
      fetchImpl: f.fetchImpl,
    });
    await client.createOrganization({ name: 'Acme', slug: 'acme' });
    await client.createOrganization({ name: 'Acme', slug: 'acme' });
    const keys = f.calls.map((c) => headersOf(c).get('idempotency-key'));
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[0]).not.toBe(keys[1]);
    await client.request('POST', '/v1/x', { body: {} });
    expect(headersOf(f.calls[2]).has('idempotency-key')).toBe(false);
  });

  it('adds If-Match and repeats array query parameters', async () => {
    const f = fakeFetch(() => json({}));
    const client = createApiClient({
      baseUrl: 'http://api.test/',
      getCsrfToken: () => 't',
      fetchImpl: f.fetchImpl,
    });
    await client.request('PUT', '/v1/orgs/1/policy', {
      ifMatch: '"3"',
      query: { status: ['a', 'b'], skip: undefined, limit: '10' },
    });
    expect(f.calls[0]?.url).toBe('http://api.test/v1/orgs/1/policy?status=a&status=b&limit=10');
    expect(headersOf(f.calls[0]).get('if-match')).toBe('"3"');
  });

  it('returns data and headers, including ETag', async () => {
    const f = fakeFetch(() => json({ a: 1 }, 200, { ETag: '"2"' }));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => null,
      fetchImpl: f.fetchImpl,
    });
    const res = await client.request<{ a: number }>('GET', '/v1/x');
    expect(res.data).toEqual({ a: 1 });
    expect(res.headers.get('etag')).toBe('"2"');
  });

  it('treats 204 as success without a body', async () => {
    const f = fakeFetch(() => new Response(null, { status: 204 }));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 't',
      fetchImpl: f.fetchImpl,
    });
    await expect(client.logout()).resolves.toBeUndefined();
  });

  it('rejects a 2xx body that does not match the contract with INVALID_RESPONSE', async () => {
    const f = fakeFetch(() => json({ nope: true }, 200, { 'X-Request-Id': 'rid-1' }));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => null,
      fetchImpl: f.fetchImpl,
    });
    await expect(client.getSession()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', requestId: 'rid-1' });
  });

  it('builds the GitHub sign-in URL with an encoded returnTo', () => {
    const client = createApiClient({ baseUrl: 'http://api.test', getCsrfToken: () => null });
    expect(client.githubLoginUrl('/o/acme?x=1')).toBe(
      'http://api.test/v1/auth/github/start?returnTo=%2Fo%2Facme%3Fx%3D1',
    );
  });
});

describe('createApiClient errors', () => {
  const envelope = {
    error: {
      code: 'VERSION_CONFLICT',
      message: 'The policy changed.',
      requestId: '0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa',
      details: [{ code: 'x', message: 'y' }],
    },
  };

  it('maps an error envelope to ApiError with code, request ID and details', async () => {
    const f = fakeFetch(() => json(envelope, 409));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 't',
      fetchImpl: f.fetchImpl,
    });
    const error = await client.request('PUT', '/v1/x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 409,
      code: 'VERSION_CONFLICT',
      message: 'The policy changed.',
      requestId: '0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa',
      details: [{ code: 'x', message: 'y' }],
    });
  });

  it('maps a non-envelope error body to code UNKNOWN and keeps the X-Request-Id header', async () => {
    const f = fakeFetch(
      () => new Response('<html>bad gateway</html>', { status: 502, headers: { 'X-Request-Id': 'rid-9' } }),
    );
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => null,
      fetchImpl: f.fetchImpl,
    });
    await expect(client.request('GET', '/v1/x')).rejects.toMatchObject({
      status: 502,
      code: 'UNKNOWN',
      requestId: 'rid-9',
    });
  });

  it('maps a network failure to status 0 and code NETWORK', async () => {
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => null,
      fetchImpl: () => Promise.reject(new TypeError('failed')),
    });
    await expect(client.getMeta()).rejects.toMatchObject({ status: 0, code: 'NETWORK', requestId: null });
  });
});

describe('createApiClient administration calls', () => {
  const orgId = '0193f6a2-0000-7000-8000-0000000000a0';
  const policy = {
    version: 3,
    settings: {
      allowedTargetKinds: ['simulated', 'local_docker', 'aws'],
      allowedRegions: ['ap-south-1'],
      maxTtlHours: 72,
      maxLifetimeHours: 168,
      maxExtensionsPerEnvironment: 3,
      maxComponentSize: 's',
      allowedImages: [],
      maxHourlyCostUsd: '0.50',
      maxTotalCostUsd: '10',
      failOnUnknownCost: true,
      quotas: { maxActiveEnvironments: { simulated: 20, local_docker: 5, aws: 2 } },
      developersCanApproveLocalTargets: true,
      requireSeparateApprover: false,
      ai: { enabled: true, requestsPerHour: 20, tokensPerDay: 200000 },
    },
    updatedAt: '2027-01-05T10:22:31.123Z',
  };

  it('returns the policy with its ETag and sends If-Match on update', async () => {
    const f = fakeFetch(() => json(policy, 200, { ETag: '"3"' }));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    const read = await client.getOrgPolicy(orgId);
    expect(read.etag).toBe('"3"');
    await client.updateOrgPolicy(orgId, read.policy.settings, read.etag);
    expect(f.calls[1]?.init.method).toBe('PUT');
    expect(headersOf(f.calls[1]).get('if-match')).toBe('"3"');
    expect(headersOf(f.calls[1]).get('x-csrf-token')).toBe('tok');
    expect(JSON.parse(f.calls[1]?.init.body as string)).toEqual({ settings: read.policy.settings });
  });

  it('sends the audit cursor and filters as query parameters and omits empty ones', async () => {
    const f = fakeFetch(() => json({ items: [], nextCursor: null }));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => null,
      fetchImpl: f.fetchImpl,
    });
    await client.listAuditEvents(orgId, { action: 'member.removed', cursor: 'abc', limit: 20 });
    const url = new URL(f.calls[0]?.url ?? '');
    expect(url.pathname).toBe(`/v1/orgs/${orgId}/audit-events`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      action: 'member.removed',
      cursor: 'abc',
      limit: '20',
    });
  });

  it('puts a secret value only in the body, never in the URL', async () => {
    const f = fakeFetch(() =>
      json({
        name: 'db-password',
        createdAt: '2027-01-05T10:22:31.123Z',
        updatedAt: '2027-01-05T10:22:31.123Z',
      }),
    );
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    await client.putSecret(orgId, 'db-password', 'TOP-SECRET-VALUE');
    expect(f.calls[0]?.url).toBe(`http://api.test/v1/orgs/${orgId}/secrets/db-password`);
    expect(f.calls[0]?.url).not.toContain('TOP-SECRET');
    expect(JSON.parse(f.calls[0]?.init.body as string)).toEqual({ value: 'TOP-SECRET-VALUE' });
  });

  it('sends an Idempotency-Key when creating API keys, invitations and targets', async () => {
    const f = fakeFetch(() => json({}, 201));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    await client.createApiKey(orgId, { name: 'x', scopes: ['read'] }).catch(() => undefined);
    await client.createInvitation(orgId, { role: 'developer' }).catch(() => undefined);
    await client
      .createTarget(orgId, {
        name: 'sim',
        kind: 'simulated',
        config: {
          kind: 'simulated',
          delays: { buildMs: 1, planMs: 1, applyMsPerResource: 1, healthMs: 1 },
          faults: [],
        },
      })
      .catch(() => undefined);
    expect(f.calls.map((c) => headersOf(c).has('idempotency-key'))).toEqual([true, true, true]);
  });

  it('sends If-Match on target updates and URL-encodes path parts', async () => {
    const f = fakeFetch(() => json({}));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    await client.updateTarget(orgId, 't 1', { enabled: false }, '"2"').catch(() => undefined);
    expect(f.calls[0]?.url).toContain('/targets/t%201');
    expect(headersOf(f.calls[0]).get('if-match')).toBe('"2"');
  });

  it('rejects a response that does not match the contract', async () => {
    const f = fakeFetch(() => json([{ name: 'x', value: 'leaked' }]));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => null,
      fetchImpl: f.fetchImpl,
    });
    await expect(client.listSecrets(orgId)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});
