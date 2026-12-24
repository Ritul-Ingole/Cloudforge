import { createAiBudgetService } from '@cloudforge/application';
import type { AiBudgetService } from '@cloudforge/application';
import { ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { respond } from '../src/http/respond.js';
import { route } from '../src/http/route.js';
import { guardAiBudget } from '../src/modules/ai/usage.js';
import { createHarness, setupOrg } from './helpers/people.js';

/**
 * T-AI-02 over HTTP: the real guard, the real budget service on the real database with a fake clock, and the real
 * error middleware. The route here stands in for the AI endpoints that CF-069 and CF-071 add; they call the same guard
 * and prove it again through a real AI endpoint.
 */

let budget: AiBudgetService | null = null;
const consume = route({
  method: 'post',
  path: '/v1/orgs/:orgId/ai/test-consume',
  permission: 'ai.use',
  handler: async (req, res) => {
    const orgId = req.ctx.org?.id ?? '';
    if (budget === null) throw new Error('budget not ready');
    await guardAiBudget(res, budget, orgId, 100);
    respond(res, 202, { accepted: true });
  },
});

const h = await createHarness({}, { extraRoutes: [consume] as never });
budget = createAiBudgetService({
  db: h.deps.db,
  clock: h.clock,
  ids: { newId },
  ai: { provider: 'mock', maxDailyCostUsd: '1.00', priceInputPer1kUsd: '0', priceOutputPer1kUsd: '0' },
});
afterAll(async () => {
  await h.close();
});

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;

async function seed(orgId: string, userId: string, at: string, n: number, tokens = 10): Promise<void> {
  const back = h.clock.now();
  h.clock.set(at);
  for (let i = 0; i < n; i += 1) {
    await h.deps.db.withTransaction((tx) =>
      (budget as AiBudgetService).record(tx, {
        organizationId: orgId,
        userId,
        feature: 'architect',
        provider: 'mock',
        modelId: null,
        templateVersion: 'architect-v1',
        status: 'succeeded',
        inputTokens: tokens,
        outputTokens: 0,
        latencyMs: 0,
        estimatedCostUsd: '0',
        promptSha256: 'd'.repeat(64),
      }),
    );
  }
  h.clock.set(back);
}

describe('T-AI-02 over HTTP', () => {
  it('answers 202 up to the 20th request of the hour, then 429 AI_BUDGET_EXCEEDED with the exact Retry-After', async () => {
    h.clock.set('2027-06-01T10:00:00Z');
    const t = await setupOrg(h, 'ai-guard-hour');
    const path = `/v1/orgs/${t.org.id}/ai/test-consume`;
    h.clock.set('2027-06-01T10:20:00Z');
    await seed(t.org.id, t.developer.id, '2027-06-01T10:05:00Z', 19);

    const allowed = await t.developer.agent.call('post', path, {});
    expect(allowed.status).toBe(202);
    expect(allowed.headers['retry-after']).toBeUndefined();

    await seed(t.org.id, t.developer.id, '2027-06-01T10:06:00Z', 1);
    const blocked = await t.developer.agent.call('post', path, {});
    expect(blocked.status).toBe(429);
    expect(errorOf(blocked).code).toBe('AI_BUDGET_EXCEEDED');
    expect(blocked.headers['retry-after']).toBe('2400');
    expect(errorOf(blocked).details).toEqual([
      {
        path: 'limit',
        code: 'requests_per_hour',
        message: 'This limit was exceeded.',
        meta: { retryAfterSeconds: 2400 },
      },
    ]);

    // The Retry-After is exact: one second before it the answer is still 429, at the hour boundary it is 202.
    h.clock.set('2027-06-01T10:59:59Z');
    const last = await t.developer.agent.call('post', path, {});
    expect(last.status).toBe(429);
    expect(last.headers['retry-after']).toBe('1');
    h.clock.set('2027-06-01T11:00:00Z');
    expect((await t.developer.agent.call('post', path, {})).status).toBe(202);
  });

  it('answers 429 with Retry-After to the next UTC day when the token limit is used up', async () => {
    h.clock.set('2027-06-01T10:00:00Z');
    const t = await setupOrg(h, 'ai-guard-day');
    const path = `/v1/orgs/${t.org.id}/ai/test-consume`;
    const policy = await t.owner.agent.call('get', `/v1/orgs/${t.org.id}/policy`);
    const settings = (policy.body as { settings: { ai: object } }).settings;
    const put = await t.owner.agent
      .call('put', `/v1/orgs/${t.org.id}/policy`, {
        settings: { ...settings, ai: { enabled: true, requestsPerHour: 20, tokensPerDay: 1000 } },
      })
      .set('If-Match', String(policy.headers['etag']));
    expect(put.status).toBe(200);

    h.clock.set('2027-06-01T10:20:00Z');
    await seed(t.org.id, t.developer.id, '2027-06-01T01:00:00Z', 1, 950);
    const blocked = await t.developer.agent.call('post', path, {});
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBe('49200');
    expect(errorOf(blocked).details?.[0]).toMatchObject({ code: 'tokens_per_day' });

    // Midnight is more than the 12 hour idle time away, so the developer signs in again at the new time.
    h.clock.set('2027-06-02T00:00:00Z');
    const again = await h.login('developer@ai-guard-day.test');
    expect((await again.call('post', path, {})).status).toBe(202);
  });
});
