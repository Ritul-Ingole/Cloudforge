import { z } from 'zod';
import { DecimalStringSchema } from './common.js';

/** One rate of a pricing catalog. `verified: false` means the rate is provisional. */
export const PricingRateSchema = z.strictObject({
  usd: DecimalStringSchema,
  verified: z.boolean(),
  basis: z.string().min(1),
});

/**
 * A committed pricing catalog. `targetKind: "local"` covers both `simulated` and `local_docker`.
 * Prices are decimal strings; they are never numbers.
 *
 * @see docs/specs/POLICY_AND_COST.md#4-pricing-catalogs
 */
export const PricingCatalogSchema = z.strictObject({
  version: z.string().min(1),
  currency: z.literal('USD'),
  targetKind: z.enum(['local', 'aws']),
  region: z.string().min(1).nullable(),
  /** `YYYY-MM-DD`. */
  retrievedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD'),
  source: z.string().min(1),
  rates: z.record(z.string(), PricingRateSchema),
  assumptions: z.record(z.string(), DecimalStringSchema),
});
export type PricingCatalog = z.infer<typeof PricingCatalogSchema>;
export type PricingRate = z.infer<typeof PricingRateSchema>;
