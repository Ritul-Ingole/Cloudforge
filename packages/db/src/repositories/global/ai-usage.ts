import type { Client } from '../../types.js';

/**
 * Deployment-wide AI figures. The daily cost cap spans every organization, so this is not a tenant repository
 * (ADR-0005). It reads one sum and never returns a row.
 */
export function aiUsageRepository(c: Client) {
  return {
    /** Estimated cost of the `bedrock` requests of all organizations in `[from, to)`, as decimal text. */
    async bedrockCostBetween(from: Date, to: Date): Promise<string> {
      const sum = await c.aiRequest.aggregate({
        where: { provider: 'bedrock', createdAt: { gte: from, lt: to }, status: { not: 'rejected_budget' } },
        _sum: { estimatedCostUsd: true },
      });
      return (sum._sum.estimatedCostUsd ?? 0).toString();
    },
  };
}

export type AiUsageRepository = ReturnType<typeof aiUsageRepository>;
