import { z } from 'zod';
import { DecimalStringSchema, IsoDateTimeSchema } from '../common.js';

/**
 * `GET /ai/usage`. The counters use two windows:
 * - `requests` counts the requests of the current UTC hour, and `windowStart` is the start of that hour
 *   ("N of 20 requests this hour"). Requests rejected for budget are not counted.
 * - `inputTokens`, `outputTokens` and `estimatedCostUsd` are totals for the current UTC day.
 *
 * @see docs/specs/API.md#11-ai
 */
export const AiUsageDtoSchema = z.strictObject({
  windowStart: IsoDateTimeSchema,
  requests: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  estimatedCostUsd: DecimalStringSchema,
  limits: z.strictObject({
    requestsPerHour: z.number().int().min(0),
    tokensPerDay: z.number().int().min(0),
  }),
});
export type AiUsageDto = z.infer<typeof AiUsageDtoSchema>;
