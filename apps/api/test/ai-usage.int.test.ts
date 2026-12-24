import { createAiBudgetService } from '@cloudforge/application';
import { AiUsageDtoSchema, DEFAULT_ORG_POLICY, ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { factories } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, setupOrg } from './helpers/people.js';
import { specYaml } from './helpers/lifecycle.js';
import { FIXTURES_DIR } from './helpers/repos.js';

/**
 * `GET /ai/usage` and the disabled paths (AI.md sections 3 and 7). The order of checks is: authentication, the
 * `ai.use` permission, then `AI_DISABLED`.
 */

const FIXTURES = { FIXTURE_REPOS_ENABLED: 'true', FIXTURE_REPOS_DIR: FIXTURES_DIR };
const off = await createHarness({ AI_PROVIDER: 'disabled', ...FIXTURES });
const on = await createHarness({ AI_PROVIDER: 'mock' });
afterAll(async () => {
  await off.close();
  await on.close();
});

const usagePath = (orgId: string): string => `/v1/orgs/${orgId}/ai/usage`;
const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;

const t = await setupOrg(off, 'ai-off');

describe('T-AI-01 AI_PROVIDER=disabled', () => {
  it('answers AI_DISABLED for a user who may use AI', async () => {
    for (const who of [t.developer, t.admin, t.owner]) {
      const res = await who.agent.call('get', usagePath(t.org.id));
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('AI_DISABLED');
    }
  });

  it('checks authentication and the ai.use permission before AI_DISABLED', async () => {
    const anonymous = await request(off.app).get(usagePath(t.org.id));
    expect(anonymous.status).toBe(401);
    expect(errorOf(anonymous).code).not.toBe('AI_DISABLED');

    const viewer = await t.viewer.agent.call('get', usagePath(t.org.id));
    expect(viewer.status).toBe(403);
    expect(errorOf(viewer).code).toBe('FORBIDDEN');

    const stranger = await t.stranger.agent.call('get', usagePath(t.org.id));
    expect(stranger.status).toBe(404);
  });

  it('keeps /v1/meta features.aiProvider in step with the configuration', async () => {
    const res = await request(off.app).get('/v1/meta');
    expect(res.status).toBe(200);
    expect((res.body as { features: { aiProvider: string } }).features.aiProvider).toBe('disabled');
    expect(off.deps.modelProvider).toBeNull();
  });

  it('leaves the manual flow working: a spec can be created with AI off', async () => {
    await factories.target(off.td.db, { organizationId: t.org.id, name: 'sim' });
    const repo = await t.owner.agent.call('post', `/v1/orgs/${t.org.id}/repositories`, {
      provider: 'local_fixture',
      fixtureName: 'demo-notes',
    });
    expect(repo.status).toBe(201);
    const project = await t.developer.agent.call('post', `/v1/orgs/${t.org.id}/projects`, {
      repositoryId: (repo.body as { id: string }).id,
      name: 'Notes',
    });
    expect(project.status).toBe(201);
    const spec = await t.developer.agent.call(
      'post',
      `/v1/orgs/${t.org.id}/projects/${(project.body as { id: string }).id}/specs`,
      { name: 'manual-spec', contentYaml: specYaml('notes-sim.yaml') },
    );
    expect(spec.status).toBe(201);
    expect(spec.body).toMatchObject({ revision: { revision: 1, source: 'manual' } });
  });
});

const a = await setupOrg(on, 'ai-a');
const b = await setupOrg(on, 'ai-b');

describe('T-AI-01 organization policy ai.enabled=false', () => {
  it('answers AI_DISABLED for that organization only', async () => {
    const policy = await a.owner.agent.call('get', `/v1/orgs/${a.org.id}/policy`);
    const etag = String(policy.headers['etag']);
    const put = await a.owner.agent
      .call('put', `/v1/orgs/${a.org.id}/policy`, {
        settings: { ...DEFAULT_ORG_POLICY, ai: { ...DEFAULT_ORG_POLICY.ai, enabled: false } },
      })
      .set('If-Match', etag);
    expect(put.status).toBe(200);

    const disabled = await a.developer.agent.call('get', usagePath(a.org.id));
    expect(disabled.status).toBe(403);
    expect(errorOf(disabled).code).toBe('AI_DISABLED');

    const other = await b.developer.agent.call('get', usagePath(b.org.id));
    expect(other.status).toBe(200);
    AiUsageDtoSchema.parse(other.body);

    // The provider is still configured, so the deployment-level feature flag is unchanged.
    const meta = await request(on.app).get('/v1/meta');
    expect((meta.body as { features: { aiProvider: string } }).features.aiProvider).toBe('mock');
  });
});

describe('GET /ai/usage', () => {
  // Signed in at the fake time the test uses, so the sessions are valid when the clock stands there.
  let t: Awaited<ReturnType<typeof setupOrg>>;
  beforeAll(async () => {
    on.clock.set('2027-06-01T10:00:00Z');
    t = await setupOrg(on, 'ai-usage');
  });
  const budget = createAiBudgetService({
    db: on.deps.db,
    clock: on.clock,
    ids: { newId },
    ai: { provider: 'mock', maxDailyCostUsd: '1.00', priceInputPer1kUsd: '0', priceOutputPer1kUsd: '0' },
  });

  async function seed(at: string, inputTokens: number, outputTokens: number): Promise<void> {
    const back = on.clock.now();
    on.clock.set(at);
    await on.deps.db.withTransaction((tx) =>
      budget.record(tx, {
        organizationId: t.org.id,
        userId: t.developer.id,
        feature: 'architect',
        provider: 'mock',
        modelId: null,
        templateVersion: 'architect-v1',
        status: 'succeeded',
        inputTokens,
        outputTokens,
        latencyMs: 0,
        estimatedCostUsd: '0',
        promptSha256: 'e'.repeat(64),
      }),
    );
    on.clock.set(back);
  }

  it('reports requests of this UTC hour, tokens of this UTC day, zero cost for the mock, and the policy limits', async () => {
    on.clock.set('2027-06-01T10:20:00Z');
    expect(AiUsageDtoSchema.parse((await t.developer.agent.call('get', usagePath(t.org.id))).body)).toEqual({
      windowStart: '2027-06-01T10:00:00.000Z',
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: '0',
      limits: { requestsPerHour: 20, tokensPerDay: 200_000 },
    });

    await seed('2027-06-01T02:00:00Z', 100, 40);
    await seed('2027-06-01T10:05:00Z', 200, 60);
    await seed('2027-06-01T10:10:00Z', 300, 80);
    const res = await t.admin.agent.call('get', usagePath(t.org.id));
    expect(res.status).toBe(200);
    expect(AiUsageDtoSchema.parse(res.body)).toEqual({
      windowStart: '2027-06-01T10:00:00.000Z',
      requests: 2,
      inputTokens: 600,
      outputTokens: 180,
      estimatedCostUsd: '0',
      limits: { requestsPerHour: 20, tokensPerDay: 200_000 },
    });
  });

  it('moves the request window with the hour', async () => {
    on.clock.set('2027-06-01T11:00:00Z');
    const res = await t.developer.agent.call('get', usagePath(t.org.id));
    expect(AiUsageDtoSchema.parse(res.body)).toMatchObject({
      windowStart: '2027-06-01T11:00:00.000Z',
      requests: 0,
      inputTokens: 600,
    });
  });

  it('does not show another organization to a stranger', async () => {
    expect((await t.stranger.agent.call('get', usagePath(t.org.id))).status).toBe(404);
  });
});
