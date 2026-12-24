import { Dec } from '@cloudforge/compiler';
import type { AppError } from '@cloudforge/core';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import type { AiUsageDto } from '@cloudforge/contracts';
import { OrgPolicySettingsSchema } from '@cloudforge/db';
import type { TxDb } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { retryAfterError } from './ai-errors.js';

/**
 * AI budgets and request records (AI.md section 7). The AI package never reads the database, so the limits and the
 * `ai_requests` rows live here.
 *
 * Windows are UTC. Requests per hour counts the current UTC hour; tokens per day and the cost cap count the current
 * UTC day. Rows with status `rejected_budget` are recorded but never counted.
 *
 * `check` and `record` are two steps, not one atomic step: requests that run at the same time can each pass `check`
 * and overshoot a limit by the number in flight.
 */

export type AiRequestStatus =
  'succeeded' | 'invalid_output' | 'provider_error' | 'timeout' | 'rejected_budget';
export type AiBudgetLimit = 'requests_per_hour' | 'tokens_per_day' | 'daily_cost';

export type AiBudgetCheck = { ok: true } | { ok: false; retryAfterSeconds: number; limit: AiBudgetLimit };

/** The settings the budget reads from the deployment configuration. The API maps its config to this type. */
export type AiBudgetConfig = {
  provider: 'disabled' | 'mock' | 'bedrock';
  /** `AI_MAX_DAILY_COST_USD`: the cap on the `bedrock` cost of all organizations together, per UTC day. */
  maxDailyCostUsd: string;
  priceInputPer1kUsd: string;
  priceOutputPer1kUsd: string;
};

export type AiRequestRecord = {
  organizationId: string;
  /** Null for an API key or system caller. */
  userId: string | null;
  feature: 'architect' | 'diagnostics';
  provider: string;
  modelId: string | null;
  templateVersion: string;
  status: AiRequestStatus;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  estimatedCostUsd: string;
  /** Accepted for the caller's `ai_proposals` row, not stored here: `ai_requests` keeps metadata only. */
  promptSha256: string;
};

/** The `AI_BUDGET_EXCEEDED` error for a failed check: 429 with the Retry-After value in its detail. */
export function aiBudgetError(check: { limit: AiBudgetLimit; retryAfterSeconds: number }): AppError {
  return retryAfterError({
    code: 'AI_BUDGET_EXCEEDED',
    message: `The AI budget is used up (${check.limit}). Try again in ${String(check.retryAfterSeconds)} seconds.`,
    path: 'limit',
    detailCode: check.limit,
    detailMessage: 'This limit was exceeded.',
    retryAfterSeconds: check.retryAfterSeconds,
  });
}

export type AiBudgetService = {
  /**
   * Whether the organization may send one more request whose input is about `estimatedInputTokens`. When several
   * limits are exceeded the answer names the one with the longest `retryAfterSeconds`.
   */
  check(orgId: string, estimatedInputTokens: number): Promise<AiBudgetCheck>;
  /** Writes one `ai_requests` row in the caller's transaction and returns its id. `createdAt` comes from the clock. */
  record(tx: TxDb, r: AiRequestRecord): Promise<string>;
  usage(orgId: string): Promise<AiUsageDto>;
  /** The organization's `ai.enabled` policy setting (default true). Another organization is not affected. */
  isEnabled(orgId: string): Promise<boolean>;
  /** Decimal text for the cost of one request: always "0" unless the provider is `bedrock`. */
  estimateCostUsd(provider: string, inputTokens: number, outputTokens: number): string;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const COST_DECIMALS = 6;
const THOUSAND = Dec.parse('1000');

function startOfHour(now: Date): Date {
  return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
}

function startOfDay(now: Date): Date {
  return new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
}

/** Whole seconds from `now` to `end`, at least 1. */
function secondsUntil(now: Date, end: Date): number {
  return Math.max(1, Math.ceil((end.getTime() - now.getTime()) / 1000));
}

export function createAiBudgetService(
  deps: Pick<ServiceDeps, 'db' | 'clock' | 'ids'> & { ai: AiBudgetConfig },
): AiBudgetService {
  const { db, clock, ids, ai } = deps;

  async function aiPolicyOf(orgId: string) {
    const row = await db.forOrg(orgId).orgPolicies.get();
    return (row === null ? DEFAULT_ORG_POLICY : OrgPolicySettingsSchema.parse(row.settings)).ai;
  }

  async function limitsOf(orgId: string): Promise<{ requestsPerHour: number; tokensPerDay: number }> {
    const policy = await aiPolicyOf(orgId);
    return { requestsPerHour: policy.requestsPerHour, tokensPerDay: policy.tokensPerDay };
  }

  function estimateCostUsd(provider: string, inputTokens: number, outputTokens: number): string {
    if (provider !== 'bedrock') return '0';
    const input = Dec.parse(String(inputTokens)).mul(Dec.parse(ai.priceInputPer1kUsd)).div(THOUSAND);
    const output = Dec.parse(String(outputTokens)).mul(Dec.parse(ai.priceOutputPer1kUsd)).div(THOUSAND);
    return input.add(output).toFixedTrim(COST_DECIMALS);
  }

  return {
    estimateCostUsd,

    async isEnabled(orgId) {
      return (await aiPolicyOf(orgId)).enabled;
    },

    async check(orgId, estimatedInputTokens) {
      const now = clock.now();
      const hourStart = startOfHour(now);
      const dayStart = startOfDay(now);
      const hourEnd = new Date(hourStart.getTime() + HOUR_MS);
      const dayEnd = new Date(dayStart.getTime() + DAY_MS);
      const limits = await limitsOf(orgId);
      const repo = db.forOrg(orgId).aiRequests;

      // Candidates in a fixed order; the longest Retry-After wins and the earlier entry wins a tie.
      const exceeded: { limit: AiBudgetLimit; retryAfterSeconds: number }[] = [];

      if ((await repo.countBetween(hourStart, hourEnd)) >= limits.requestsPerHour) {
        exceeded.push({ limit: 'requests_per_hour', retryAfterSeconds: secondsUntil(now, hourEnd) });
      }

      const day = await repo.totalsBetween(dayStart, dayEnd);
      if (day.inputTokens + day.outputTokens + estimatedInputTokens > limits.tokensPerDay) {
        exceeded.push({ limit: 'tokens_per_day', retryAfterSeconds: secondsUntil(now, dayEnd) });
      }

      if (ai.provider === 'bedrock') {
        const spent = Dec.parse(await db.global.aiUsage.bedrockCostBetween(dayStart, dayEnd));
        const next = Dec.parse(estimateCostUsd('bedrock', estimatedInputTokens, 0));
        if (spent.add(next).cmp(Dec.parse(ai.maxDailyCostUsd)) > 0) {
          exceeded.push({ limit: 'daily_cost', retryAfterSeconds: secondsUntil(now, dayEnd) });
        }
      }

      let worst: (typeof exceeded)[number] | undefined;
      for (const candidate of exceeded) {
        if (worst === undefined || candidate.retryAfterSeconds > worst.retryAfterSeconds) worst = candidate;
      }
      return worst === undefined ? { ok: true } : { ok: false, ...worst };
    },

    async record(tx, r) {
      const id = ids.newId();
      await tx.forOrg(r.organizationId).aiRequests.create({
        id,
        feature: r.feature,
        userId: r.userId,
        provider: r.provider,
        modelId: r.modelId,
        promptTemplateVersion: r.templateVersion,
        status: r.status,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        latencyMs: r.latencyMs,
        estimatedCostUsd: r.estimatedCostUsd,
        createdAt: clock.now(),
      });
      return id;
    },

    async usage(orgId) {
      const now = clock.now();
      const hourStart = startOfHour(now);
      const dayStart = startOfDay(now);
      const limits = await limitsOf(orgId);
      const repo = db.forOrg(orgId).aiRequests;
      const requests = await repo.countBetween(hourStart, new Date(hourStart.getTime() + HOUR_MS));
      const day = await repo.totalsBetween(dayStart, new Date(dayStart.getTime() + DAY_MS));
      return {
        windowStart: hourStart.toISOString(),
        requests,
        inputTokens: day.inputTokens,
        outputTokens: day.outputTokens,
        estimatedCostUsd: Dec.parse(day.estimatedCostUsd).toFixedTrim(COST_DECIMALS),
        limits,
      };
    },
  };
}
