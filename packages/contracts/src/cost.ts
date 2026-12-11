import { z } from 'zod';
import { DecimalStringSchema } from './common.js';
import { COST_STATUSES } from './enums.js';

/**
 * Cost estimate of a plan. Unknown values are `null`, never zero.
 *
 * @see docs/specs/API.md#3-common-schemas
 */
export const CostEstimateSchema = z.strictObject({
  status: z.enum(COST_STATUSES),
  hourlyUsd: DecimalStringSchema.nullable(),
  totalUsd: DecimalStringSchema.nullable(),
  oneTimeUsd: DecimalStringSchema.nullable(),
  lineItems: z.array(
    z.strictObject({
      resource: z.string(),
      dimension: z.string(),
      quantity: z.string(),
      unit: z.string(),
      rateUsd: DecimalStringSchema.nullable(),
      hourlyUsd: DecimalStringSchema.nullable(),
      verified: z.boolean(),
    }),
  ),
  assumptions: z.array(z.string()),
  pricingVersion: z.string(),
});
export type CostEstimate = z.infer<typeof CostEstimateSchema>;
