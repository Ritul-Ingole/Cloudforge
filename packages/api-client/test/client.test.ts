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

  it('passes the abort signal of validateSpec to fetch, and an aborted call rejects as a network failure', async () => {
    const controller = new AbortController();
    const { calls, fetchImpl } = fakeFetch(() =>
      json({ valid: true, issues: [], specDigest: null, normalized: null }),
    );
    const client = createApiClient({ baseUrl: 'http://api.test', getCsrfToken: () => null, fetchImpl });
    await client.validateSpec('o1', { contentYaml: 'a: 1' }, controller.signal);
    expect(calls[0]?.init.signal).toBe(controller.signal);
    await client.validateSpec('o1', { contentYaml: 'a: 1' });
    expect(calls[1]?.init.signal).toBeUndefined();

    const aborting = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => null,
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    const pending = aborting.validateSpec('o1', { contentYaml: 'a: 1' }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 0, code: 'NETWORK' });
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

  it('createAnalysis posts an idempotent request; component overrides round-trip their ETag', async () => {
    const empty = { components: {}, edges: { add: [], remove: [] } };
    const dto = { version: 0, overrides: empty, updatedAt: null };
    const f = fakeFetch(() => json(dto, 200, { ETag: '"0"' }));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    const read = await client.getComponentOverrides(orgId, 'p1');
    expect(read.etag).toBe('"0"');
    await client.putComponentOverrides(orgId, 'p1', empty, read.etag);
    expect(f.calls[1]?.init.method).toBe('PUT');
    expect(headersOf(f.calls[1]).get('if-match')).toBe('"0"');
    expect(JSON.parse(f.calls[1]?.init.body as string)).toEqual({ overrides: empty });

    const g = fakeFetch(() => json({}, 500));
    const other = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: g.fetchImpl,
    });
    await other.createAnalysis(orgId, 'p1').catch(() => undefined);
    expect(g.calls[0]?.init.method).toBe('POST');
    expect(new URL(g.calls[0]?.url ?? '').pathname).toBe(`/v1/orgs/${orgId}/projects/p1/analyses`);
    expect(headersOf(g.calls[0]).get('idempotency-key')).toBeTruthy();
  });

  it('sends a fresh Idempotency-Key for createArchitectProposal and createDiagnosis, and none for the reads', async () => {
    const f = fakeFetch(() => json({}, 500));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    const body = { projectId: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e11', prompt: 'a web app' };
    await client.createArchitectProposal(orgId, body).catch(() => undefined);
    await client.createArchitectProposal(orgId, body).catch(() => undefined);
    await client.createDiagnosis(orgId, 'op1').catch(() => undefined);
    await client.getArchitectProposal(orgId, 'p1').catch(() => undefined);
    await client.listDiagnoses(orgId, 'op1').catch(() => undefined);
    expect(f.calls.map((c) => [c.init.method, new URL(c.url).pathname])).toEqual([
      ['POST', `/v1/orgs/${orgId}/ai/architect-proposals`],
      ['POST', `/v1/orgs/${orgId}/ai/architect-proposals`],
      ['POST', `/v1/orgs/${orgId}/operations/op1/diagnoses`],
      ['GET', `/v1/orgs/${orgId}/ai/architect-proposals/p1`],
      ['GET', `/v1/orgs/${orgId}/operations/op1/diagnoses`],
    ]);
    const keys = f.calls.slice(0, 3).map((c) => headersOf(c).get('idempotency-key'));
    expect(keys.every((k) => typeof k === 'string' && k.length > 0)).toBe(true);
    expect(new Set(keys).size).toBe(3);
    expect(headersOf(f.calls[3]).has('idempotency-key')).toBe(false);
    expect(headersOf(f.calls[4]).has('idempotency-key')).toBe(false);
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

describe('createApiClient repositories and projects', () => {
  const ORG = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
  const REPO = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e11';
  const PROJECT = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e12';
  const repository = {
    id: REPO,
    provider: 'local_fixture',
    fullName: 'fixtures/demo-notes',
    defaultBranch: 'main',
    isPrivate: false,
    trustedForBuild: true,
    connectionLabel: 'Local fixture — not connected to GitHub',
    createdAt: '2027-01-05T10:22:31.123Z',
    disconnectedAt: null,
  };
  const project = {
    id: PROJECT,
    repositoryId: REPO,
    name: 'Notes',
    slug: 'notes',
    rootPath: '.',
    createdAt: '2027-01-05T10:22:31.123Z',
    archivedAt: null,
    latestAnalysis: null,
  };
  const make = (body: unknown, status = 200) => {
    const f = fakeFetch(() => json(body, status));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    return { f, client };
  };

  it('connects a repository with an idempotency key and parses the DTO', async () => {
    const { f, client } = make(repository, 201);
    const result = await client.connectRepository(ORG, {
      provider: 'local_fixture',
      fixtureName: 'demo-notes',
    });
    expect(result.trustedForBuild).toBe(true);
    expect(f.calls[0]?.url).toBe(`http://api.test/v1/orgs/${ORG}/repositories`);
    expect(f.calls[0]?.init.method).toBe('POST');
    expect(headersOf(f.calls[0]).get('idempotency-key')).toBeTruthy();
    expect(headersOf(f.calls[0]).get('x-csrf-token')).toBe('tok');
    expect(JSON.parse(f.calls[0]?.init.body as string)).toEqual({
      provider: 'local_fixture',
      fixtureName: 'demo-notes',
    });
  });

  it('lists repositories and refs with paging and filters in the query', async () => {
    const page = make({ items: [repository], nextCursor: null });
    await page.client.listRepositories(ORG, { includeDisconnected: true, limit: 5, cursor: 'abc' });
    const url = new URL(page.f.calls[0]?.url ?? '');
    expect(url.pathname).toBe(`/v1/orgs/${ORG}/repositories`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      includeDisconnected: 'true',
      limit: '5',
      cursor: 'abc',
    });

    const refs = make({
      items: [
        { type: 'branch', name: 'main', commitSha: 'a'.repeat(40), pullRequestNumber: null, title: null },
      ],
      nextCursor: null,
    });
    const result = await refs.client.listRefs(ORG, REPO, 'branch', { limit: 10 });
    expect(result.items[0]?.name).toBe('main');
    const refUrl = new URL(refs.f.calls[0]?.url ?? '');
    expect(refUrl.pathname).toBe(`/v1/orgs/${ORG}/repositories/${REPO}/refs`);
    expect(Object.fromEntries(refUrl.searchParams)).toEqual({ limit: '10', type: 'branch' });
  });

  it('patches trust, disconnects and reads repositories', async () => {
    const patch = make(repository);
    await patch.client.updateRepository(ORG, REPO, { trustedForBuild: false });
    expect(patch.f.calls[0]?.init.method).toBe('PATCH');
    expect(JSON.parse(patch.f.calls[0]?.init.body as string)).toEqual({ trustedForBuild: false });

    const del = fakeFetch(() => new Response(null, { status: 204 }));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: del.fetchImpl,
    });
    await client.disconnectRepository(ORG, REPO);
    expect(del.calls[0]?.init.method).toBe('DELETE');
    expect(del.calls[0]?.url).toBe(`http://api.test/v1/orgs/${ORG}/repositories/${REPO}`);

    const get = make(repository);
    expect((await get.client.getRepository(ORG, REPO)).fullName).toBe('fixtures/demo-notes');
  });

  it('creates, lists, updates and archives projects', async () => {
    const created = make(project, 201);
    await created.client.createProject(ORG, { repositoryId: REPO, name: 'Notes' });
    expect(headersOf(created.f.calls[0]).get('idempotency-key')).toBeTruthy();

    const list = make({ items: [project], nextCursor: null });
    await list.client.listProjects(ORG, { repositoryId: REPO, includeArchived: false, sort: '-createdAt' });
    expect(Object.fromEntries(new URL(list.f.calls[0]?.url ?? '').searchParams)).toEqual({
      repositoryId: REPO,
      includeArchived: 'false',
      sort: '-createdAt',
    });

    const rename = make({ ...project, name: 'Renamed' });
    expect((await rename.client.updateProject(ORG, PROJECT, { name: 'Renamed' })).name).toBe('Renamed');
    const archive = make({ ...project, archivedAt: '2027-01-06T00:00:00.000Z' });
    expect((await archive.client.archiveProject(ORG, PROJECT)).archivedAt).not.toBeNull();
    expect(archive.f.calls[0]?.url).toBe(`http://api.test/v1/orgs/${ORG}/projects/${PROJECT}/archive`);
    expect((await make(project).client.getProject(ORG, PROJECT)).slug).toBe('notes');
  });

  it('reads GitHub app info, installations, candidates, fixtures and the install link', async () => {
    expect(await make({ enabled: false, appSlug: null }).client.getGithubApp()).toEqual({
      enabled: false,
      appSlug: null,
    });
    const link = make({ installUrl: 'https://github.com/apps/x/installations/new?state=s' });
    expect((await link.client.createGithubInstallLink(ORG)).installUrl).toContain('installations/new');
    expect(link.f.calls[0]?.init.method).toBe('POST');
    const inst = make([
      {
        id: REPO,
        installationId: 7,
        accountLogin: 'octo',
        accountType: 'Organization',
        repositorySelection: 'all',
        suspendedAt: null,
      },
    ]);
    expect((await inst.client.listGithubInstallations(ORG))[0]?.installationId).toBe(7);
    const cand = make({
      items: [
        {
          providerRepoId: '1',
          fullName: 'o/r',
          private: true,
          defaultBranch: 'main',
          alreadyConnected: false,
        },
      ],
      nextCursor: 'next',
    });
    const page = await cand.client.listInstallationRepositories(ORG, REPO, { limit: 2 });
    expect(page.nextCursor).toBe('next');
    expect(new URL(cand.f.calls[0]?.url ?? '').pathname).toBe(
      `/v1/orgs/${ORG}/github/installations/${REPO}/repositories`,
    );
    expect(await make([{ name: 'demo-notes', description: 'x' }]).client.listFixtures(ORG)).toEqual([
      { name: 'demo-notes', description: 'x' },
    ]);
  });

  it('rejects a response that does not match the DTO', async () => {
    const { client } = make({ ...repository, extra: true });
    await expect(client.getRepository(ORG, REPO)).rejects.toBeInstanceOf(ApiError);
  });
});

describe('createApiClient operations', () => {
  const ORG = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
  const OPERATION = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e20';
  const operation = {
    id: OPERATION,
    type: 'analyze',
    status: 'running',
    phase: 'detect',
    environmentId: null,
    projectId: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e12',
    planId: null,
    analysisId: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e21',
    attemptCount: 1,
    maxAttempts: 3,
    nextAttemptAt: null,
    cancelRequestedAt: null,
    failure: null,
    result: null,
    requestedBy: { kind: 'user', id: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e01', displayName: 'Alice' },
    reason: null,
    createdAt: '2027-01-05T10:22:31.123Z',
    startedAt: '2027-01-05T10:22:32.000Z',
    finishedAt: null,
  };
  const make = (body: unknown, status = 200) => {
    const f = fakeFetch(() => json(body, status));
    const client = createApiClient({
      baseUrl: 'http://api.test',
      getCsrfToken: () => 'tok',
      fetchImpl: f.fetchImpl,
    });
    return { f, client };
  };

  it('getOperation reads one operation and parses the DTO', async () => {
    const { f, client } = make(operation);
    const read = await client.getOperation(ORG, OPERATION);
    expect(read.status).toBe('running');
    expect(new URL(f.calls[0]?.url ?? '').pathname).toBe(`/v1/orgs/${ORG}/operations/${OPERATION}`);
    expect(f.calls[0]?.init.method ?? 'GET').toBe('GET');
  });

  it('listOperations sends paging and repeated status filters and omits empty ones', async () => {
    const { f, client } = make({ items: [operation], nextCursor: null });
    const page = await client.listOperations(ORG, { limit: 10, status: ['failed', 'outcome_unknown'] });
    expect(page.items).toHaveLength(1);
    const url = new URL(f.calls[0]?.url ?? '');
    expect(url.pathname).toBe(`/v1/orgs/${ORG}/operations`);
    expect(url.searchParams.get('limit')).toBe('10');
    expect(url.searchParams.getAll('status')).toEqual(['failed', 'outcome_unknown']);
    expect(url.searchParams.has('environmentId')).toBe(false);
    expect(url.searchParams.has('cursor')).toBe(false);
  });

  it('applyPlan posts the approval id with an idempotency key and parses the 202 body', async () => {
    const applying = {
      ...operation,
      type: 'apply',
      status: 'queued',
      phase: null,
      planId: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e30',
    };
    const { f, client } = make({ operation: applying }, 202);
    const approvalId = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e31';
    const result = await client.applyPlan(ORG, applying.planId, { approvalId });
    expect(result.operation.type).toBe('apply');
    expect(new URL(f.calls[0]?.url ?? '').pathname).toBe(`/v1/orgs/${ORG}/plans/${applying.planId}/apply`);
    expect(f.calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(f.calls[0]?.init.body as string)).toEqual({ approvalId });
    expect(headersOf(f.calls[0]).get('idempotency-key')).toBeTruthy();
    expect(headersOf(f.calls[0]).get('x-csrf-token')).toBe('tok');
    const bad = make({ operation: applying, extra: 1 }, 202);
    await expect(bad.client.applyPlan(ORG, applying.planId, { approvalId })).rejects.toBeInstanceOf(ApiError);
  });

  it('sends the environment actions with the right method, path, body and idempotency key', async () => {
    const ENV = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e40';
    const environment = {
      id: ENV,
      projectId: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e12',
      name: 'demo',
      status: 'deleting',
      statusLabel: 'Deleting',
      target: { id: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e41', name: 'sim', kind: 'simulated' },
      spec: { id: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e42', name: 'spec' },
      ref: { type: 'branch', name: 'main', pullRequestNumber: null },
      currentCommitSha: null,
      latestCommitSha: null,
      updateAvailable: false,
      ttlHours: 24,
      expiresAt: '2027-01-06T10:00:00.000Z',
      extensionCount: 0,
      endpoints: [],
      activeOperationId: null,
      openPlanId: null,
      lastAppliedPlanId: null,
      deleteRequestedAt: null,
      deleteReason: null,
      needsInterventionReason: null,
      cost: null,
      version: 1,
      createdBy: { kind: 'user', id: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e01', displayName: 'Alice' },
      createdAt: '2027-01-05T10:22:31.123Z',
      updatedAt: '2027-01-05T10:22:31.123Z',
      deletedAt: null,
    };
    const destroy = { ...operation, type: 'destroy', status: 'queued', phase: null, environmentId: ENV };
    const path = (call: Call | undefined) => new URL(call?.url ?? '').pathname;

    const del = make({ environment, operation: destroy }, 202);
    const deleted = await del.client.deleteEnvironment(ORG, ENV);
    expect(deleted.operation?.type).toBe('destroy');
    expect(del.f.calls[0]?.init.method).toBe('DELETE');
    expect(path(del.f.calls[0])).toBe(`/v1/orgs/${ORG}/environments/${ENV}`);
    expect(headersOf(del.f.calls[0]).get('idempotency-key')).toBeTruthy();
    expect(headersOf(del.f.calls[0]).get('x-csrf-token')).toBe('tok');
    const waiting = make({ environment, operation: null }, 202);
    expect((await waiting.client.deleteEnvironment(ORG, ENV)).operation).toBeNull();

    const force = make({ environment, operation: destroy }, 202);
    await force.client.forceDestroyEnvironment(ORG, ENV, { confirmName: 'demo' });
    expect(force.f.calls[0]?.init.method).toBe('POST');
    expect(path(force.f.calls[0])).toBe(`/v1/orgs/${ORG}/environments/${ENV}/force-destroy`);
    expect(JSON.parse(force.f.calls[0]?.init.body as string)).toEqual({ confirmName: 'demo' });
    expect(headersOf(force.f.calls[0]).get('idempotency-key')).toBeTruthy();

    const extend = make(environment);
    await extend.client.extendEnvironment(ORG, ENV, { hours: 12 });
    expect(path(extend.f.calls[0])).toBe(`/v1/orgs/${ORG}/environments/${ENV}/extend`);
    expect(JSON.parse(extend.f.calls[0]?.init.body as string)).toEqual({ hours: 12 });
    expect(headersOf(extend.f.calls[0]).get('idempotency-key')).toBeNull();

    const reconcile = make({ operation: { ...operation, type: 'reconcile' } }, 202);
    await reconcile.client.reconcileEnvironment(ORG, ENV);
    expect(path(reconcile.f.calls[0])).toBe(`/v1/orgs/${ORG}/environments/${ENV}/reconcile`);
    expect(headersOf(reconcile.f.calls[0]).get('idempotency-key')).toBeTruthy();

    const bad = make({ environment, operation: destroy, extra: 1 }, 202);
    await expect(bad.client.deleteEnvironment(ORG, ENV)).rejects.toBeInstanceOf(ApiError);
  });

  it('reads operation logs with afterSeq, limit and attempt, and leaves out what is not set', async () => {
    const line = {
      seq: 3,
      ts: '2027-01-05T10:22:31.123Z',
      level: 'info',
      phase: 'detect',
      attempt: 2,
      message: 'hello',
    };
    const { f, client } = make({ items: [line], nextAfterSeq: 3 });
    const page = await client.getOperationLogs(ORG, OPERATION, { afterSeq: 2, limit: 100, attempt: 2 });
    expect(page.items[0]?.message).toBe('hello');
    const url = new URL(f.calls[0]?.url ?? '');
    expect(url.pathname).toBe(`/v1/orgs/${ORG}/operations/${OPERATION}/logs`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ afterSeq: '2', limit: '100', attempt: '2' });
    await client.getOperationLogs(ORG, OPERATION);
    expect([...new URL(f.calls[1]?.url ?? '').searchParams.keys()]).toEqual([]);
    const bad = make({ items: [{ ...line, level: 'loud' }], nextAfterSeq: null });
    await expect(bad.client.getOperationLogs(ORG, OPERATION)).rejects.toBeInstanceOf(ApiError);
  });

  it('cancels with POST and retries with POST and an idempotency key', async () => {
    const cancel = make({ ...operation, status: 'cancel_requested' });
    expect((await cancel.client.cancelOperation(ORG, OPERATION)).status).toBe('cancel_requested');
    expect(cancel.f.calls[0]?.init.method).toBe('POST');
    expect(new URL(cancel.f.calls[0]?.url ?? '').pathname).toBe(
      `/v1/orgs/${ORG}/operations/${OPERATION}/cancel`,
    );
    const retry = make({ operation: { ...operation, status: 'queued' } }, 202);
    const created = await retry.client.retryOperation(ORG, OPERATION);
    expect(created.operation.status).toBe('queued');
    expect(new URL(retry.f.calls[0]?.url ?? '').pathname).toBe(
      `/v1/orgs/${ORG}/operations/${OPERATION}/retry`,
    );
    expect(headersOf(retry.f.calls[0]).get('idempotency-key')).toBeTruthy();
    const conflict = make(
      {
        error: {
          code: 'OPERATION_NOT_CANCELLABLE',
          message: 'No.',
          requestId: '0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa',
        },
      },
      409,
    );
    await expect(conflict.client.cancelOperation(ORG, OPERATION)).rejects.toMatchObject({
      status: 409,
      code: 'OPERATION_NOT_CANCELLABLE',
    });
  });

  it('rejects an operation that does not match the DTO', async () => {
    const { client } = make({ ...operation, extra: true });
    await expect(client.getOperation(ORG, OPERATION)).rejects.toBeInstanceOf(ApiError);
    const bad = make({ ...operation, status: 'melting' });
    await expect(bad.client.getOperation(ORG, OPERATION)).rejects.toBeInstanceOf(ApiError);
  });
});
