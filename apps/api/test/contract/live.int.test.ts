import '@cloudforge/contracts/openapi';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { signGithubBody } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Test } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { WEB_ORIGIN } from '../helpers/harness.js';
import type { Agent } from '../helpers/harness.js';
import { setupLifecycle, specYaml } from '../helpers/lifecycle.js';
import { WEBHOOK_SECRET } from '../helpers/repos.js';
import { startStreamServer } from '../helpers/sse.js';
import { registeredRoutes } from '../../src/http/route.js';
import { document, resolve, verify } from './validator.js';

/**
 * T-API-06, live part. Real requests go to the real app and every response is checked against the committed document:
 * the status must be declared for the operation, and the body must match the declared schema (pagination and error
 * envelopes included). `covered` and `errorOnly` are printed at the end; the operations in neither list are the ones the
 * live test does not call.
 */

const lc = await setupLifecycle('c74');
const { r, h, t, db } = lc;
const orgPath = (p: string): string => r.orgPath(p);

afterAll(async () => {
  await r.close();
  console.log(`LIVE COVERED (success): ${[...covered].sort().join(', ')}`);
  console.log(
    `LIVE COVERED (error only): ${[...errorOnly]
      .filter((o) => !covered.has(o))
      .sort()
      .join(', ')}`,
  );
  const all = new Set<string>();
  for (const item of Object.values(document.paths))
    for (const op of Object.values(item)) all.add(op.operationId);
  console.log(
    `LIVE NOT CALLED: ${[...all]
      .filter((o) => !covered.has(o) && !errorOnly.has(o))
      .sort()
      .join(', ')}`,
  );
});

await db.orgPolicy.update({
  where: { organizationId: t.org.id },
  data: {
    settings: {
      ...DEFAULT_ORG_POLICY,
      quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
    },
  },
});

const covered = new Set<string>();
const errorOnly = new Set<string>();

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Awaits a request, checks it against the document and returns the response. */
async function seen(method: Method, urlPath: string, test: Test, expectStatus?: number) {
  const res = await test;
  const op = resolve(method, urlPath);
  expect(op, `no route for ${method.toUpperCase()} ${urlPath}`).not.toBeNull();
  if (op === null) throw new Error('unreachable');
  const body: unknown = res.headers['content-type']?.includes('json') === true ? res.body : res.text;
  const verdict = verify(op, res.status, body, res.headers['content-type'] ?? '');
  expect(
    verdict,
    `${method.toUpperCase()} ${urlPath} -> ${String(res.status)} ${JSON.stringify(res.body).slice(0, 300)}`,
  ).toEqual({ ok: true });
  if (expectStatus !== undefined) {
    expect(res.status, `${method.toUpperCase()} ${urlPath}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(
      expectStatus,
    );
  }
  (res.status < 400 ? covered : errorOnly).add(op.operationId);
  return res;
}

/** A call as a signed-in person. */
function as(agent: Agent) {
  return (
    method: Method,
    urlPath: string,
    body?: unknown,
    headers: Record<string, string> = {},
    expectStatus?: number,
  ) => {
    let test = agent.call(method, urlPath, body);
    for (const [k, v] of Object.entries(headers)) test = test.set(k, v);
    return seen(method, urlPath, test, expectStatus);
  };
}
/** A call without a session. */
function anon(method: Method, urlPath: string, body?: unknown, expectStatus?: number) {
  let test = request(h.app)[method](urlPath).set('Origin', WEB_ORIGIN);
  if (body !== undefined) test = test.send(body as object);
  return seen(method, urlPath, test, expectStatus);
}
const key = (): Record<string, string> => ({ 'Idempotency-Key': newId() });

const owner = as(t.owner.agent);
const developer = as(t.developer.agent);
const viewer = as(t.viewer.agent);

describe('T-API-06: live responses match the document', () => {
  it('T-API-06: health, readiness, meta, sign-in, session and sign-out', async () => {
    await anon('get', '/healthz', undefined, 200);
    const ready = await anon('get', '/readyz');
    expect([200, 503]).toContain(ready.status);
    await anon('get', '/v1/meta', undefined, 200);
    await anon('post', '/v1/auth/dev-login', { email: `owner@c74.test` }, 200);
    await anon('post', '/v1/auth/dev-login', { email: 'nobody@c74.test' }, 404);
    await anon('post', '/v1/auth/dev-login', { email: 7 }, 400);
    await anon('get', '/v1/auth/github/start?returnTo=/', undefined, 302);
    await anon('get', '/v1/auth/github/callback?code=abc&state=not-a-state', undefined, 302);
    await anon('get', '/v1/session', undefined, 401);
    const session = await owner('get', '/v1/session', undefined, {}, 200);
    expect((session.body as { memberships: unknown[] }).memberships.length).toBeGreaterThan(0);
    const email = `leaver@c74.test`;
    await h.createUser(email, 'leaver');
    const leaver = as(await h.login(email));
    await leaver('post', '/v1/auth/logout', undefined, {}, 204);
    await anon('get', '/v1/orgs/not-a-uuid/members', undefined, 400);
    await anon('get', `/v1/orgs/${t.org.id}/members`, undefined, 401);
  });

  it('T-API-06: organizations, members and invitations', async () => {
    await owner('get', '/v1/orgs', undefined, {}, 200);
    await owner('post', '/v1/orgs', { name: 'Second', slug: 'c74-second' }, key(), 201);
    await owner('post', '/v1/orgs', { name: 'Second', slug: 'c74-second' }, key(), 409);
    await owner('get', orgPath(''), undefined, {}, 200);
    await owner('patch', orgPath(''), { name: 'Renamed' }, {}, 200);
    await viewer('patch', orgPath(''), { name: 'No' }, {}, 403);
    await owner('get', orgPath('/members'), undefined, {}, 200);

    const invited = await owner('post', orgPath('/invitations'), { role: 'developer' }, key(), 201);
    const token = (invited.body as { token: string }).token;
    await owner('get', orgPath('/invitations'), undefined, {}, 200);
    const email = 'joiner@c74.test';
    await h.createUser(email, 'joiner');
    const joinerAgent = await h.login(email);
    await as(joinerAgent)('post', '/v1/invitations/accept', { token }, {}, 200);
    await as(joinerAgent)('post', '/v1/invitations/accept', { token }, {}, 422);
    await owner('patch', orgPath(`/members/${joinerAgent.userId}`), { role: 'viewer' }, {}, 200);
    await owner('delete', orgPath(`/members/${joinerAgent.userId}`), undefined, {}, 204);
    const list = await owner('get', orgPath('/invitations'), undefined, {}, 200);
    const accepted = (list.body as { id: string; acceptedAt: string | null }[]).find(
      (i) => i.acceptedAt !== null,
    );
    expect(accepted).toBeDefined();
    await owner('delete', orgPath(`/invitations/${accepted?.id ?? newId()}`), undefined, {}, 409);
    const second = await owner('post', orgPath('/invitations'), { role: 'viewer' }, key(), 201);
    await owner(
      'delete',
      orgPath(`/invitations/${(second.body as { invitation: { id: string } }).invitation.id}`),
      undefined,
      {},
      204,
    );
  });

  it('T-API-06: policy, targets, secrets, API keys and audit events', async () => {
    const policy = await owner('get', orgPath('/policy'), undefined, {}, 200);
    const etag = String(policy.headers['etag']);
    await owner('put', orgPath('/policy'), { settings: DEFAULT_ORG_POLICY }, { 'If-Match': etag }, 200);
    await owner('put', orgPath('/policy'), { settings: DEFAULT_ORG_POLICY }, { 'If-Match': etag }, 409);

    await owner('get', orgPath('/targets'), undefined, {}, 200);
    const created = await owner(
      'post',
      orgPath('/targets'),
      { name: 'sim-two', kind: 'simulated', config: { kind: 'simulated' } },
      key(),
      201,
    );
    const targetId = (created.body as { id: string }).id;
    const got = await owner('get', orgPath(`/targets/${targetId}`), undefined, {}, 200);
    await owner(
      'patch',
      orgPath(`/targets/${targetId}`),
      { enabled: false },
      { 'If-Match': String(got.headers['etag']) },
      200,
    );

    await owner('put', orgPath('/secrets/demo-token'), { value: 'a-value-for-the-test' }, {}, 200);
    await owner('get', orgPath('/secrets'), undefined, {}, 200);
    await owner('delete', orgPath('/secrets/demo-token'), undefined, {}, 204);
    await owner('put', orgPath('/secrets/Bad_Name'), { value: 'x' }, {}, 400);

    const made = await owner('post', orgPath('/api-keys'), { name: 'live', scopes: ['read'] }, key(), 201);
    await owner('get', orgPath('/api-keys'), undefined, {}, 200);
    await owner(
      'delete',
      orgPath(`/api-keys/${(made.body as { apiKey: { id: string } }).apiKey.id}`),
      undefined,
      {},
      204,
    );

    const first = await owner('get', orgPath('/audit-events?limit=1'), undefined, {}, 200);
    const next = (first.body as { nextCursor: string | null }).nextCursor;
    expect(next).not.toBeNull();
    await owner(
      'get',
      orgPath(`/audit-events?limit=1&cursor=${encodeURIComponent(next ?? '')}`),
      undefined,
      {},
      200,
    );
    await owner('get', orgPath('/audit-events?cursor=tampered'), undefined, {}, 400);
  });

  it('T-API-06: GitHub, fixtures, repositories and refs', async () => {
    await owner('get', '/v1/github/app', undefined, {}, 200);
    await owner('post', orgPath('/github/install-links'), undefined, {}, 200);
    await owner(
      'get',
      '/v1/github/setup?installation_id=1&setup_action=install&state=bad',
      undefined,
      {},
      302,
    );
    await owner('get', orgPath('/github/installations'), undefined, {}, 200);
    await owner('get', orgPath(`/github/installations/${newId()}/repositories`), undefined, {}, 404);

    const raw = JSON.stringify({ zen: 'Keep it simple.' });
    const hook = request(h.app)
      .post('/v1/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', newId())
      .set('X-Hub-Signature-256', signGithubBody(WEBHOOK_SECRET, raw))
      .send(raw);
    const hooked = await seen('post', '/v1/webhooks/github', hook);
    expect([200, 202]).toContain(hooked.status);
    await seen(
      'post',
      '/v1/webhooks/github',
      request(h.app)
        .post('/v1/webhooks/github')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'ping')
        .send(raw),
      401,
    );

    await owner('get', orgPath('/fixtures'), undefined, {}, 200);
    const compose = await owner(
      'post',
      orgPath('/repositories'),
      { provider: 'local_fixture', fixtureName: 'compose-basic' },
      key(),
      201,
    );
    const composeId = (compose.body as { id: string }).id;
    await owner(
      'post',
      orgPath('/repositories'),
      { provider: 'local_fixture', fixtureName: 'compose-basic' },
      key(),
      409,
    );
    const page = await owner('get', orgPath('/repositories?limit=1'), undefined, {}, 200);
    expect((page.body as { nextCursor: string | null }).nextCursor).not.toBeNull();
    await owner('get', orgPath(`/repositories/${lc.repo.id}`), undefined, {}, 200);
    await owner('patch', orgPath(`/repositories/${lc.repo.id}`), { trustedForBuild: true }, {}, 200);
    await owner('get', orgPath(`/repositories/${lc.repo.id}/refs?type=branch`), undefined, {}, 200);
    await owner('delete', orgPath(`/repositories/${composeId}`), undefined, {}, 204);
  });

  it('T-API-06: projects, analyses, component overrides and specs', async () => {
    const second = await developer(
      'post',
      orgPath('/projects'),
      { repositoryId: lc.repo.id, name: 'Docs' },
      key(),
      201,
    );
    const secondId = (second.body as { id: string }).id;
    await developer('get', orgPath('/projects?limit=1'), undefined, {}, 200);
    await developer('get', orgPath(`/projects/${lc.project.id}`), undefined, {}, 200);
    await developer('patch', orgPath(`/projects/${secondId}`), { name: 'Docs 2' }, {}, 200);
    await developer('post', orgPath(`/projects/${secondId}/archive`), undefined, {}, 200);

    const analysis = await developer('post', orgPath(`/projects/${lc.project.id}/analyses`), {}, key(), 202);
    const analysisId = (analysis.body as { analysis: { id: string } }).analysis.id;
    await developer('get', orgPath(`/projects/${lc.project.id}/analyses`), undefined, {}, 200);
    await developer('get', orgPath(`/analyses/${analysisId}`), undefined, {}, 200);
    await developer('get', orgPath(`/projects/${lc.project.id}/component-overrides`), undefined, {}, 200);
    await developer(
      'put',
      orgPath(`/projects/${lc.project.id}/component-overrides`),
      { overrides: { components: {}, edges: { add: [], remove: [] } } },
      { 'If-Match': '"0"' },
      200,
    );

    const created = await developer(
      'post',
      orgPath(`/projects/${lc.project.id}/specs`),
      { name: 'live-spec', contentYaml: specYaml('notes-sim.yaml') },
      key(),
      201,
    );
    const specId = (created.body as { spec: { id: string } }).spec.id;
    await developer('get', orgPath(`/projects/${lc.project.id}/specs`), undefined, {}, 200);
    await developer('get', orgPath(`/specs/${specId}`), undefined, {}, 200);
    await developer('get', orgPath(`/specs/${specId}/revisions`), undefined, {}, 200);
    await developer('get', orgPath(`/specs/${specId}/revisions/1`), undefined, {}, 200);
    await developer(
      'post',
      orgPath(`/specs/${specId}/revisions`),
      { baseRevision: 1, contentYaml: specYaml('notes-sim.yaml') },
      key(),
      201,
    );
    await developer(
      'post',
      orgPath(`/specs/${specId}/revisions`),
      { baseRevision: 1, contentYaml: specYaml('notes-sim.yaml') },
      key(),
      409,
    );
    await developer(
      'post',
      orgPath('/spec-validations'),
      { contentYaml: specYaml('notes-sim.yaml') },
      {},
      200,
    );
    const spare = await lc.createSpec('notes-sim.yaml', 'spare');
    await developer('post', orgPath(`/specs/${spare.specId}/archive`), undefined, {}, 200);
  });

  it('T-API-06: environments, plans, approvals and operations', async () => {
    const sim = await lc.simEnvironment();
    await developer('get', orgPath('/environments?limit=1'), undefined, {}, 200);
    await developer('get', orgPath(`/environments/${sim.envId}`), undefined, {}, 200);
    await developer('get', orgPath(`/environments/${sim.envId}/resources`), undefined, {}, 200);
    await developer('get', orgPath(`/environments/${sim.envId}/events`), undefined, {}, 200);
    const body = {
      projectId: lc.project.id,
      name: 'live-env',
      specId: sim.specId,
      ref: { type: 'branch', name: 'main' },
    };
    const made = await developer('post', orgPath('/environments'), body, key(), 201);
    await developer('post', orgPath('/environments'), body, key(), 409);
    await developer('post', orgPath(`/environments/${sim.envId}/extend`), { hours: 1 });
    await as(t.admin.agent)('post', orgPath(`/environments/${sim.envId}/reconcile`), undefined, key());
    await owner('post', orgPath(`/environments/${sim.envId}/force-destroy`), { confirmName: 'wrong' }, key());
    const stuck = await lc.simEnvironment();
    await db.environment.update({ where: { id: stuck.envId }, data: { status: 'needs_intervention' } });
    const stuckRow = await db.environment.findUniqueOrThrow({ where: { id: stuck.envId } });
    await owner(
      'post',
      orgPath(`/environments/${stuck.envId}/force-destroy`),
      { confirmName: stuckRow.name },
      key(),
    );

    await developer(
      'delete',
      orgPath(`/environments/${(made.body as { id: string }).id}`),
      undefined,
      key(),
      202,
    );
  });

  it('T-API-06: plans, approvals, apply and operations', async () => {
    const fresh = await lc.simEnvironment();
    const plan = await developer(
      'post',
      orgPath(`/environments/${fresh.envId}/plans`),
      { commitSha: 'c'.repeat(40), prepare: false },
      key(),
      201,
    );
    const planId = (plan.body as { id: string }).id;
    await developer('get', orgPath(`/environments/${fresh.envId}/plans`), undefined, {}, 200);
    await developer('get', orgPath(`/plans/${planId}`), undefined, {}, 200);
    await developer('post', orgPath(`/plans/${planId}/cancel`), undefined, {}, 200);
    await developer('post', orgPath(`/plans/${planId}/cancel`));
    const again = await lc.simEnvironment();
    const second = await developer(
      'post',
      orgPath(`/environments/${again.envId}/plans`),
      { commitSha: 'c'.repeat(40), prepare: false },
      key(),
      201,
    );
    await developer(
      'post',
      orgPath(`/plans/${(second.body as { id: string }).id}/prepare`),
      undefined,
      key(),
    );

    const seed = await approvedPlan();
    const apply = await developer(
      'post',
      orgPath(`/plans/${seed.planId}/apply`),
      { approvalId: seed.approvalId },
      key(),
      202,
    );
    const operationId = (apply.body as { operation: { id: string } }).operation.id;
    await developer(
      'post',
      orgPath(`/plans/${seed.planId}/apply`),
      { approvalId: seed.approvalId },
      key(),
      409,
    );
    const other = await approvedPlan();
    await developer('delete', orgPath(`/approvals/${other.approvalId}`), undefined, {}, 200);

    await developer('get', orgPath('/operations?limit=1'), undefined, {}, 200);
    await developer('get', orgPath(`/operations/${operationId}`), undefined, {}, 200);
    await developer('get', orgPath(`/operations/${operationId}/logs`), undefined, {}, 200);
    await developer('post', orgPath(`/operations/${operationId}/retry`), undefined, key(), 409);
    await developer('post', orgPath(`/operations/${operationId}/cancel`), undefined, {}, 200);
    await developer('post', orgPath(`/operations/${operationId}/cancel`), undefined, {}, 409);
    await developer('get', orgPath(`/operations/${newId()}`), undefined, {}, 404);
  });

  it('T-API-06: the AI routes', async () => {
    const proposal = await developer(
      'post',
      orgPath('/ai/architect-proposals'),
      { projectId: lc.project.id, prompt: 'An api with a postgres database for 4 hours.' },
      key(),
      201,
    );
    await developer(
      'get',
      orgPath(`/ai/architect-proposals/${(proposal.body as { id: string }).id}`),
      undefined,
      {},
      200,
    );
    await developer('get', orgPath('/ai/usage'), undefined, {}, 200);
    const failed = await failedOperation();
    await developer('post', orgPath(`/operations/${failed}/diagnoses`), undefined, key(), 201);
    await developer('get', orgPath(`/operations/${failed}/diagnoses`), undefined, {}, 200);
    await developer(
      'post',
      orgPath('/ai/architect-proposals'),
      { projectId: lc.project.id, prompt: '' },
      key(),
      400,
    );
    await viewer(
      'post',
      orgPath('/ai/architect-proposals'),
      { projectId: lc.project.id, prompt: 'x' },
      key(),
      403,
    );
  });

  it('T-API-06: webhook subscriptions and deliveries', async () => {
    const hooks = orgPath('/webhook-subscriptions');
    const created = await owner(
      'post',
      hooks,
      { url: 'https://93.184.216.34/in', eventTypes: ['*'] },
      key(),
      201,
    );
    const id = (created.body as { subscription: { id: string } }).subscription.id;
    await owner('post', hooks, { url: 'https://10.0.0.1/in', eventTypes: ['*'] }, key(), 422);
    await owner('post', hooks, { url: 'https://93.184.216.34/in', eventTypes: [] }, key(), 400);
    await owner('get', hooks, undefined, {}, 200);
    await owner('get', `${hooks}/${id}`, undefined, {}, 200);
    await owner(
      'patch',
      `${hooks}/${id}`,
      { description: 'live', eventTypes: ['environment.ready'] },
      {},
      200,
    );
    await owner('post', `${hooks}/${id}/test`, undefined, {}, 202);
    const page = await owner('get', `${hooks}/${id}/deliveries?limit=1`, undefined, {}, 200);
    expect((page.body as { items: { eventType: string }[] }).items[0]?.eventType).toBe('cloudforge.ping');
    await owner('get', `${hooks}/${id}/deliveries?status=pending`, undefined, {}, 200);
    await owner('post', `${hooks}/${id}/rotate-secret`, undefined, {}, 200);
    await viewer('get', hooks, undefined, {}, 403);
    await db.webhookSubscription.update({ where: { id }, data: { status: 'disabled' } });
    await owner('post', `${hooks}/${id}/test`, undefined, {}, 409);
    await owner('delete', `${hooks}/${id}`, undefined, {}, 204);
    await owner('get', `${hooks}/${id}`, undefined, {}, 404);
  });

  it('T-API-06: the event stream answers 200 text/event-stream', async () => {
    const server = await startStreamServer(h);
    try {
      const login = await fetch(`${server.url}/v1/auth/dev-login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify({ email: `owner@c74.test` }),
      });
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const res = await fetch(`${server.url}${orgPath('/stream')}`, { headers: { cookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const op = resolve('get', orgPath('/stream'));
      expect(op?.operationId).toBe('streamEvents');
      expect(
        verify(op ?? { operationId: '', method: 'get', template: '' }, 200, '', 'text/event-stream'),
      ).toEqual({ ok: true });
      covered.add('streamEvents');
      await res.body?.cancel();
    } finally {
      await server.close();
    }
  });

  it('T-API-06: the validator refuses an undeclared status, a wrong body and a body where none is declared', () => {
    const health = resolve('get', '/healthz');
    if (health === null) throw new Error('healthz is not routed');
    expect(verify(health, 200, { status: 'ok' }, 'application/json; charset=utf-8')).toEqual({ ok: true });
    expect(verify(health, 200, { status: 'down' }, 'application/json').ok).toBe(false);
    expect(verify(health, 200, { status: 'ok', extra: 1 }, 'application/json').ok).toBe(false);
    expect(verify(health, 418, {}, 'application/json').ok).toBe(false);
    const logout = resolve('post', '/v1/auth/logout');
    if (logout === null) throw new Error('logout is not routed');
    expect(verify(logout, 204, '', 'text/plain')).toEqual({ ok: true });
    expect(verify(logout, 204, { unexpected: true }, 'application/json').ok).toBe(false);
  });

  it('T-API-06: every mounted route is in the document', () => {
    const mounted = registeredRoutes().map(
      (m) => `${m.method} ${m.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`,
    );
    const inDocument = new Set<string>();
    for (const [p, item] of Object.entries(document.paths))
      for (const m of Object.keys(item)) inDocument.add(`${m} ${p}`);
    expect(mounted.filter((m) => !inDocument.has(m))).toEqual([]);
    expect(mounted).toHaveLength(inDocument.size);
  });
});

const DIGEST = 'a'.repeat(64);

/** A plan approved without applyImmediately, so no apply operation exists yet (the recipe of apply-plan.int.test.ts). */
async function approvedPlan(): Promise<{ planId: string; approvalId: string }> {
  const { envId } = await lc.simEnvironment();
  const created = await t.developer.agent.call('post', orgPath(`/environments/${envId}/plans`), {
    commitSha: 'c'.repeat(40),
    prepare: false,
  });
  const planId = (created.body as { id: string }).id;
  const executionPlanId = newId();
  await db.executionPlan.create({
    data: {
      id: executionPlanId,
      organizationId: t.org.id,
      planId,
      operationId: newId(),
      status: 'accepted',
      targetKind: 'simulated',
      executionPlanDigest: DIGEST,
      changeSummary: {},
      conformance: {},
      policyResult: [],
      imageDigests: {},
      expiresAt: new Date(Date.now() + 24 * 3_600_000),
    },
  });
  await db.plan.update({
    where: { id: planId },
    data: { status: 'awaiting_approval', executionPlanId, costHourlyUsd: '0.04', costStatus: 'estimated' },
  });
  const res = await seen(
    'post',
    orgPath(`/plans/${planId}/approvals`),
    t.developer.agent
      .call('post', orgPath(`/plans/${planId}/approvals`), {
        executionPlanDigest: DIGEST,
        acknowledgedCostUsdPerHour: '5',
        applyImmediately: false,
      })
      .set(key()),
    201,
  );
  return { planId, approvalId: (res.body as { approval: { id: string } }).approval.id };
}

/** A failed operation of the organization, which a diagnosis may explain. */
async function failedOperation(): Promise<string> {
  const id = newId();
  await db.operation.create({
    data: {
      id,
      organizationId: t.org.id,
      type: 'apply',
      status: 'failed',
      phase: 'verify_health',
      requestedBy: 'system:test',
      maxAttempts: 3,
      attemptCount: 1,
      failureCode: 'HEALTH_CHECK_FAILED',
      failureClass: 'non_retryable',
      failureMessage: 'Health checks did not pass.',
      correlationId: newId(),
    },
  });
  await db.operationLogLine.createMany({
    data: [
      {
        organizationId: t.org.id,
        operationId: id,
        attemptNumber: 1,
        seq: 1,
        ts: new Date(),
        level: 'warn',
        phase: 'verify_health',
        message: 'api: connection refused',
      },
    ],
  });
  return id;
}
