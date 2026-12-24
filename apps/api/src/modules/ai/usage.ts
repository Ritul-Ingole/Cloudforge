import type { AiBudgetService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import type { ModelProvider } from '@cloudforge/ai';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';

/**
 * AI is available for an organization when a provider is configured and the organization's policy has
 * `ai.enabled`. Otherwise `403 AI_DISABLED`. Only that organization is affected; the manual flow never depends on this.
 *
 * @see docs/specs/AI.md#3-providers
 */
export async function assertAiEnabled(
  provider: ModelProvider | null,
  budget: AiBudgetService,
  orgId: string,
): Promise<void> {
  if (provider === null || !(await budget.isEnabled(orgId))) {
    throw new AppError('AI_DISABLED', 'AI features are disabled.');
  }
}

/**
 * Checks the budget and, over a limit, sets `Retry-After` (whole seconds) and throws `429 AI_BUDGET_EXCEEDED`.
 * Every AI endpoint that sends a request to a provider calls this first.
 *
 * @see docs/specs/AI.md#7-budgets-and-limits
 */
export async function guardAiBudget(
  res: Response,
  budget: AiBudgetService,
  orgId: string,
  estimatedInputTokens: number,
): Promise<void> {
  const result = await budget.check(orgId, estimatedInputTokens);
  if (result.ok) return;
  res.setHeader('Retry-After', String(result.retryAfterSeconds));
  throw new AppError(
    'AI_BUDGET_EXCEEDED',
    `The AI budget is used up (${result.limit}). Try again in ${String(result.retryAfterSeconds)} seconds.`,
    {
      details: [
        {
          path: 'limit',
          code: result.limit,
          message: 'This limit was exceeded.',
          meta: { retryAfterSeconds: result.retryAfterSeconds },
        },
      ],
    },
  );
}

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

/** `GET /v1/orgs/{orgId}/ai/usage`. Authentication and `ai.use` come first, then `AI_DISABLED`. */
export function getAiUsage(provider: ModelProvider | null, budget: AiBudgetService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = orgId(req);
    await assertAiEnabled(provider, budget, id);
    respond(res, 200, await budget.usage(id));
  };
}
