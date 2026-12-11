import { z } from 'zod';
import { DecimalStringSchema } from './common.js';
import { TARGET_KINDS } from './enums.js';

const count = z.number().int().min(0);

/**
 * Organization policy settings stored in `org_policies.settings`. Every field has a default, so
 * `OrgPolicySettingsSchema.parse({})` yields the documented defaults.
 *
 * @see docs/specs/POLICY_AND_COST.md#2-org-policy-settings
 */
export const OrgPolicySettingsSchema = z.strictObject({
  allowedTargetKinds: z.array(z.enum(TARGET_KINDS)).default(['simulated', 'local_docker', 'aws']),
  allowedRegions: z.array(z.string().min(1)).default(['ap-south-1']),
  maxTtlHours: z.number().int().min(1).max(168).default(72),
  maxLifetimeHours: z.number().int().min(1).max(336).default(168),
  maxExtensionsPerEnvironment: z.number().int().min(0).max(10).default(3),
  maxComponentSize: z.enum(['xs', 's', 'm']).default('s'),
  allowedImages: z.array(z.string().min(1)).default([]),
  maxHourlyCostUsd: DecimalStringSchema.default('0.50'),
  maxTotalCostUsd: DecimalStringSchema.default('10'),
  failOnUnknownCost: z.boolean().default(true),
  quotas: z
    .strictObject({
      maxActiveEnvironments: z
        .strictObject({
          simulated: count.default(20),
          local_docker: count.default(5),
          aws: count.default(2),
        })
        .default({ simulated: 20, local_docker: 5, aws: 2 }),
    })
    .default({ maxActiveEnvironments: { simulated: 20, local_docker: 5, aws: 2 } }),
  developersCanApproveLocalTargets: z.boolean().default(true),
  requireSeparateApprover: z.boolean().default(false),
  ai: z
    .strictObject({
      enabled: z.boolean().default(true),
      requestsPerHour: count.default(20),
      tokensPerDay: count.default(200000),
    })
    .default({ enabled: true, requestsPerHour: 20, tokensPerDay: 200000 }),
});
export type OrgPolicySettings = z.infer<typeof OrgPolicySettingsSchema>;

export const DEFAULT_ORG_POLICY: OrgPolicySettings = OrgPolicySettingsSchema.parse({});
