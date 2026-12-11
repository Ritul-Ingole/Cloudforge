import { z } from 'zod';

/**
 * Result of evaluating one policy rule.
 *
 * @see docs/specs/API.md#3-common-schemas
 */
export const PolicyResultSchema = z.strictObject({
  ruleId: z.string().min(1),
  severity: z.enum(['deny', 'warn']),
  outcome: z.enum(['pass', 'deny', 'warn']),
  message: z.string(),
  path: z.string().optional(),
});
export type PolicyResult = z.infer<typeof PolicyResultSchema>;
