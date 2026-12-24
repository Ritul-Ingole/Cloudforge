import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { createFakeClock, newId } from '@cloudforge/core';
import { createDb } from '@cloudforge/db';
import { createTestDatabase } from '@cloudforge/test-utils';
import { afterAll, describe, expect, it } from 'vitest';
import { createAiBudgetService } from '../src/services/ai-budget.js';
import type { AiBudgetConfig, AiRequestRecord } from '../src/services/ai-budget.js';

/**
 * AI budgets against the real database with a fake clock (AI.md section 7). Windows are UTC: requests per hour count
 * the current hour, tokens per day and the cost cap count the current day; `rejected_budget` rows never count.
 */

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 6 });
const clock = createFakeClock('2027-06-01T10:20:00Z');

const MOCK: AiBudgetConfig = {
  provider: 'mock',
  maxDailyCostUsd: '1.00',
  priceInputPer1kUsd: '0.003',
  priceOutputPer1kUsd: '0.015',
};
const BEDROCK: AiBudgetConfig = { ...MOCK, provider: 'bedrock' };

const budget = createAiBudgetService({ db, clock, ids: { newId }, ai: MOCK });
const bedrockBudget = createAiBudgetService({ db, clock, ids: { newId }, ai: BEDROCK });

afterAll(async () => {
  await db.close();
  await td.drop();
});

let counter = 0;
async function newOrg(ai: { enabled?: boolean; requestsPerHour?: number; tokensPerDay?: number } = {}) {
  counter += 1;
  const org = await db.global.organizations.create({
    slug: `ai-${String(counter)}`,
    name: `ai-${String(counter)}`,
  });
  await db.forOrg(org.id).orgPolicies.create({
    ...DEFAULT_ORG_POLICY,
    ai: { ...DEFAULT_ORG_POLICY.ai, ...ai },
  });
  return org.id;
}

function row(orgId: string, over: Partial<AiRequestRecord> = {}): AiRequestRecord {
  return {
    organizationId: orgId,
    userId: newId(),
    feature: 'architect',
    provider: 'mock',
    modelId: null,
    templateVersion: 'architect-v1',
    status: 'succeeded',
    inputTokens: 100,
    outputTokens: 50,
    latencyMs: 0,
    estimatedCostUsd: '0',
    promptSha256: 'f'.repeat(64),
    ...over,
  };
}

/** Writes rows as if the clock stood at `at`, then puts the clock back. */
async function seed(orgId: string, at: string, rows: Partial<AiRequestRecord>[], service = budget) {
  const back = clock.now();
  clock.set(at);
  for (const r of rows) await db.withTransaction((tx) => service.record(tx, row(orgId, r)));
  clock.set(back);
}
const many = (n: number, over: Partial<AiRequestRecord> = {}): Partial<AiRequestRecord>[] =>
  Array.from({ length: n }, () => over);

describe('T-AI-02 requests per hour', () => {
  it('allows the 20th request and rejects the 21st with Retry-After to the top of the next hour', async () => {
    const org = await newOrg();
    clock.set('2027-06-01T10:20:00Z');
    await seed(org, '2027-06-01T10:05:00Z', many(19));
    expect(await budget.check(org, 100)).toEqual({ ok: true });

    await seed(org, '2027-06-01T10:06:00Z', many(1));
    expect(await budget.check(org, 100)).toEqual({
      ok: false,
      limit: 'requests_per_hour',
      retryAfterSeconds: 2400,
    });
  });

  it('counts only the current UTC hour, and a new hour opens the budget again', async () => {
    const org = await newOrg({ requestsPerHour: 3 });
    clock.set('2027-06-01T10:20:00Z');
    await seed(org, '2027-06-01T09:59:59Z', many(5));
    expect(await budget.check(org, 1)).toEqual({ ok: true });

    await seed(org, '2027-06-01T10:00:00Z', many(3));
    const over = await budget.check(org, 1);
    expect(over).toMatchObject({ ok: false, limit: 'requests_per_hour' });

    clock.set('2027-06-01T11:00:00Z');
    expect(await budget.check(org, 1)).toEqual({ ok: true });
  });

  it('records rejected_budget rows but does not count them', async () => {
    const org = await newOrg({ requestsPerHour: 2 });
    clock.set('2027-06-01T10:20:00Z');
    await seed(
      org,
      '2027-06-01T10:10:00Z',
      many(5, { status: 'rejected_budget', inputTokens: 0, outputTokens: 0 }),
    );
    expect(await budget.check(org, 1)).toEqual({ ok: true });
    expect((await budget.usage(org)).requests).toBe(0);
    expect(await db.forOrg(org).aiRequests.countBetween(new Date(0), new Date('2100-01-01'))).toBe(0);
    const stored = await db.raw.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM ai_requests WHERE organization_id = $1::uuid AND status = 'rejected_budget'",
      [org],
    );
    expect(stored[0]?.n).toBe('5');
  });

  it('reports whole seconds, at least 1', async () => {
    const org = await newOrg({ requestsPerHour: 1 });
    await seed(org, '2027-06-01T10:10:00Z', many(1));
    clock.set('2027-06-01T10:59:59.700Z');
    expect(await budget.check(org, 1)).toEqual({
      ok: false,
      limit: 'requests_per_hour',
      retryAfterSeconds: 1,
    });
    clock.set('2027-06-01T10:59:58.100Z');
    expect(await budget.check(org, 1)).toEqual({
      ok: false,
      limit: 'requests_per_hour',
      retryAfterSeconds: 2,
    });
  });
});

describe('T-AI-02 tokens per day', () => {
  it('rejects when used plus the estimate exceeds the limit, and passes at the limit', async () => {
    const org = await newOrg({ tokensPerDay: 1000 });
    clock.set('2027-06-01T10:20:00Z');
    await seed(org, '2027-06-01T01:00:00Z', [{ inputTokens: 400, outputTokens: 200 }]);
    expect(await budget.check(org, 400)).toEqual({ ok: true });
    // 13 hours and 40 minutes to the next UTC midnight.
    expect(await budget.check(org, 401)).toEqual({
      ok: false,
      limit: 'tokens_per_day',
      retryAfterSeconds: 49_200,
    });
  });

  it('does not count yesterday, and opens again at the next UTC day', async () => {
    const org = await newOrg({ tokensPerDay: 500 });
    await seed(org, '2027-05-31T23:59:00Z', [{ inputTokens: 900, outputTokens: 900 }]);
    clock.set('2027-06-01T10:20:00Z');
    expect(await budget.check(org, 400)).toEqual({ ok: true });

    await seed(org, '2027-06-01T09:00:00Z', [{ inputTokens: 300, outputTokens: 100 }]);
    expect(await budget.check(org, 200)).toMatchObject({ ok: false, limit: 'tokens_per_day' });
    clock.set('2027-06-02T00:00:00Z');
    expect(await budget.check(org, 200)).toEqual({ ok: true });
  });

  it('does not count rejected_budget rows toward the tokens', async () => {
    const org = await newOrg({ tokensPerDay: 100 });
    clock.set('2027-06-01T10:20:00Z');
    await seed(org, '2027-06-01T10:00:00Z', [
      { status: 'rejected_budget', inputTokens: 5000, outputTokens: 5000 },
    ]);
    expect(await budget.check(org, 100)).toEqual({ ok: true });
  });
});

describe('T-AI-02 several limits at once', () => {
  it('reports the limit with the longest Retry-After', async () => {
    const org = await newOrg({ requestsPerHour: 1, tokensPerDay: 100 });
    clock.set('2027-06-01T10:20:00Z');
    await seed(org, '2027-06-01T10:10:00Z', [{ inputTokens: 90, outputTokens: 20 }]);
    expect(await budget.check(org, 10)).toEqual({
      ok: false,
      limit: 'tokens_per_day',
      retryAfterSeconds: 49_200,
    });
  });

  it('on a tie the earlier limit in the fixed order is reported', async () => {
    const org = await newOrg({ requestsPerHour: 1, tokensPerDay: 100 });
    clock.set('2027-06-01T23:30:00Z');
    await seed(org, '2027-06-01T23:10:00Z', [{ inputTokens: 90, outputTokens: 20 }]);
    expect(await budget.check(org, 10)).toEqual({
      ok: false,
      limit: 'requests_per_hour',
      retryAfterSeconds: 1800,
    });
  });
});

describe('T-AI-02 deployment-wide daily cost (bedrock only)', () => {
  it('sums bedrock rows of all organizations and rejects when sum plus the input estimate exceeds the cap', async () => {
    const a = await newOrg();
    const b = await newOrg();
    const c = await newOrg();
    clock.set('2027-06-01T10:20:00Z');
    await seed(
      a,
      '2027-06-01T08:00:00Z',
      [{ provider: 'bedrock', estimatedCostUsd: '0.600000' }],
      bedrockBudget,
    );
    expect(await bedrockBudget.check(c, 100)).toEqual({ ok: true });

    await seed(
      b,
      '2027-06-01T09:00:00Z',
      [{ provider: 'bedrock', estimatedCostUsd: '0.399900' }],
      bedrockBudget,
    );
    // 0.9999 + 100 tokens at 0.003 per 1k = 0.0003 more: 1.0002 > 1.00.
    expect(await bedrockBudget.check(c, 100)).toEqual({
      ok: false,
      limit: 'daily_cost',
      retryAfterSeconds: 49_200,
    });
    // 10 tokens cost 0.00003: 0.99993 is within the cap.
    expect(await bedrockBudget.check(c, 10)).toEqual({ ok: true });
  });

  it('ignores mock rows and yesterday, and never applies when the provider is not bedrock', async () => {
    // Its own UTC day: the cost sum spans every organization, so rows of the test above must not leak in.
    const a = await newOrg();
    const c = await newOrg();
    clock.set('2027-07-15T10:20:00Z');
    await seed(
      a,
      '2027-07-14T23:00:00Z',
      [{ provider: 'bedrock', estimatedCostUsd: '5.000000' }],
      bedrockBudget,
    );
    await seed(a, '2027-07-15T08:00:00Z', [{ provider: 'mock', estimatedCostUsd: '5.000000' }]);
    expect(await bedrockBudget.check(c, 100)).toEqual({ ok: true });

    await seed(
      a,
      '2027-07-15T08:30:00Z',
      [{ provider: 'bedrock', estimatedCostUsd: '5.000000' }],
      bedrockBudget,
    );
    expect(await bedrockBudget.check(c, 100)).toMatchObject({ ok: false, limit: 'daily_cost' });
    expect(await budget.check(c, 100)).toEqual({ ok: true });
  });

  it('estimates cost with exact decimals for bedrock and as "0" for the mock', () => {
    expect(budget.estimateCostUsd('mock', 5000, 5000)).toBe('0');
    expect(bedrockBudget.estimateCostUsd('mock', 5000, 5000)).toBe('0');
    expect(bedrockBudget.estimateCostUsd('bedrock', 1000, 500)).toBe('0.0105');
    expect(bedrockBudget.estimateCostUsd('bedrock', 0, 0)).toBe('0');
    expect(bedrockBudget.estimateCostUsd('bedrock', 1, 1)).toBe('0.000018');
  });
});

describe('record', () => {
  it('sets createdAt from the injected clock, not the database clock', async () => {
    const org = await newOrg();
    clock.set('2027-06-01T10:20:00Z');
    await seed(org, '2030-01-02T03:04:05.678Z', many(1));
    const rows = await db
      .forOrg(org)
      .aiRequests.countBetween(new Date('2030-01-02T00:00:00Z'), new Date('2030-01-03T00:00:00Z'));
    expect(rows).toBe(1);
    const stored = await db.raw.query<{ created_at: Date }>(
      'SELECT created_at FROM ai_requests WHERE organization_id = $1::uuid',
      [org],
    );
    expect(stored[0]?.created_at.toISOString()).toBe('2030-01-02T03:04:05.678Z');
  });

  it('stores metadata only: no transcript, no prompt text, and the prompt hash is not kept here', async () => {
    const org = await newOrg();
    clock.set('2027-06-01T10:20:00Z');
    const sha = 'abcdef0123456789'.repeat(4);
    const id = await db.withTransaction((tx) =>
      budget.record(
        tx,
        row(org, {
          promptSha256: sha,
          status: 'invalid_output',
          modelId: 'm-1',
          latencyMs: 12,
          inputTokens: 7,
          outputTokens: 3,
          estimatedCostUsd: '0.5',
        }),
      ),
    );
    const stored = await db.raw.query<Record<string, unknown>>(
      'SELECT * FROM ai_requests WHERE id = $1::uuid',
      [id],
    );
    expect(stored).toHaveLength(1);
    const r = stored[0] as Record<string, unknown>;
    expect(Object.keys(r).sort()).toEqual(
      [
        'api_key_id',
        'created_at',
        'estimated_cost_usd',
        'feature',
        'id',
        'input_tokens',
        'latency_ms',
        'model_id',
        'organization_id',
        'output_tokens',
        'prompt_template_version',
        'provider',
        'status',
        'transcript',
        'user_id',
      ].sort(),
    );
    expect(r['transcript']).toBeNull();
    expect(JSON.stringify(r)).not.toContain(sha);
    expect(r).toMatchObject({
      feature: 'architect',
      provider: 'mock',
      model_id: 'm-1',
      prompt_template_version: 'architect-v1',
      status: 'invalid_output',
      input_tokens: 7,
      output_tokens: 3,
      latency_ms: 12,
    });
  });

  it('is part of the caller transaction: a rollback leaves no row', async () => {
    const org = await newOrg();
    clock.set('2027-06-01T10:20:00Z');
    await expect(
      db.withTransaction(async (tx) => {
        await budget.record(tx, row(org));
        throw new Error('forced rollback');
      }),
    ).rejects.toThrow('forced rollback');
    expect((await budget.usage(org)).requests).toBe(0);
  });
});

describe('usage', () => {
  it('counts requests in this UTC hour and tokens and cost over this UTC day, with the policy limits', async () => {
    const org = await newOrg({ requestsPerHour: 7, tokensPerDay: 12_345 });
    clock.set('2027-06-01T10:20:30Z');
    await seed(org, '2027-06-01T03:00:00Z', [{ inputTokens: 10, outputTokens: 5, estimatedCostUsd: '0.25' }]);
    await seed(org, '2027-06-01T10:01:00Z', [
      { inputTokens: 20, outputTokens: 10, estimatedCostUsd: '0.5' },
      { inputTokens: 30, outputTokens: 15, estimatedCostUsd: '0.125' },
    ]);
    await seed(org, '2027-05-31T10:30:00Z', [{ inputTokens: 999, outputTokens: 999, estimatedCostUsd: '9' }]);
    expect(await budget.usage(org)).toEqual({
      windowStart: '2027-06-01T10:00:00.000Z',
      requests: 2,
      inputTokens: 60,
      outputTokens: 30,
      estimatedCostUsd: '0.875',
      limits: { requestsPerHour: 7, tokensPerDay: 12_345 },
    });
  });

  it('is zero for an organization with no requests', async () => {
    const org = await newOrg();
    clock.set('2027-06-01T10:20:00Z');
    expect(await budget.usage(org)).toEqual({
      windowStart: '2027-06-01T10:00:00.000Z',
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: '0',
      limits: { requestsPerHour: 20, tokensPerDay: 200_000 },
    });
  });

  it('keeps organizations apart', async () => {
    const a = await newOrg();
    const b = await newOrg();
    clock.set('2027-06-01T10:20:00Z');
    await seed(a, '2027-06-01T10:10:00Z', many(4));
    expect((await budget.usage(b)).requests).toBe(0);
    expect((await budget.usage(a)).requests).toBe(4);
  });
});

describe('isEnabled', () => {
  it('follows the policy of that organization only, and defaults to true', async () => {
    const off = await newOrg({ enabled: false });
    const on = await newOrg({ enabled: true });
    expect(await budget.isEnabled(off)).toBe(false);
    expect(await budget.isEnabled(on)).toBe(true);

    const bare = await db.global.organizations.create({ slug: 'ai-no-policy', name: 'no policy' });
    expect(await budget.isEnabled(bare.id)).toBe(true);
  });
});
