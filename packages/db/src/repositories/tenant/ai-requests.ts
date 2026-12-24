import type { AiFeature, AiRequestStatus } from '../../generated/prisma/client.js';
import type { Client, AiRequestRow } from '../../types.js';

/** What `create` stores. Metadata only: there is no column for a prompt or a response (transcript stays null). */
export type NewAiRequest = {
  id: string;
  feature: AiFeature;
  userId: string | null;
  provider: string;
  modelId: string | null;
  promptTemplateVersion: string;
  status: AiRequestStatus;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  /** Decimal text with at most 6 fraction digits. */
  estimatedCostUsd: string;
  /** Set by the caller from its clock, so a window query agrees with the clock the budget uses. */
  createdAt: Date;
};

export type AiWindowTotals = { inputTokens: number; outputTokens: number; estimatedCostUsd: string };

/**
 * The `ai_requests` rows of one organization (AI.md section 7). Window queries cover `[from, to)` and skip
 * `rejected_budget` rows: those are recorded, but they never reached a provider and do not count toward a limit.
 */
export function aiRequestsRepository(c: Client, organizationId: string) {
  return {
    create(row: NewAiRequest): Promise<AiRequestRow> {
      return c.aiRequest.create({
        data: {
          id: row.id,
          organizationId,
          feature: row.feature,
          provider: row.provider,
          modelId: row.modelId,
          promptTemplateVersion: row.promptTemplateVersion,
          status: row.status,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          latencyMs: row.latencyMs,
          estimatedCostUsd: row.estimatedCostUsd,
          createdAt: row.createdAt,
          ...(row.userId === null ? {} : { userId: row.userId }),
        },
      });
    },

    get(id: string): Promise<AiRequestRow | null> {
      return c.aiRequest.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },

    /** Requests in `[from, to)` that count toward the hourly limit. */
    countBetween(from: Date, to: Date): Promise<number> {
      return c.aiRequest.count({
        where: { organizationId, createdAt: { gte: from, lt: to }, status: { not: 'rejected_budget' } },
      });
    },

    /** Token and cost totals in `[from, to)` over the rows that count toward a limit. */
    async totalsBetween(from: Date, to: Date): Promise<AiWindowTotals> {
      const sum = await c.aiRequest.aggregate({
        where: { organizationId, createdAt: { gte: from, lt: to }, status: { not: 'rejected_budget' } },
        _sum: { inputTokens: true, outputTokens: true, estimatedCostUsd: true },
      });
      return {
        inputTokens: sum._sum.inputTokens ?? 0,
        outputTokens: sum._sum.outputTokens ?? 0,
        estimatedCostUsd: (sum._sum.estimatedCostUsd ?? 0).toString(),
      };
    },
  };
}

export type AiRequestsRepository = ReturnType<typeof aiRequestsRepository>;
