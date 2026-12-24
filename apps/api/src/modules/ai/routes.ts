import type { AiBudgetService } from '@cloudforge/application';
import type { ModelProvider } from '@cloudforge/ai';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { getAiUsage } from './usage.js';

/** @see docs/specs/API.md#11-ai */
export function aiRoutes(
  provider: ModelProvider | null,
  budget: AiBudgetService,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/ai/usage',
      permission: 'ai.use',
      handler: getAiUsage(provider, budget),
    }),
  ] as RouteDef<unknown, unknown>[];
}
