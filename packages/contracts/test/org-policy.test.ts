import { describe, expect, it } from 'vitest';
import { DEFAULT_ORG_POLICY, OrgPolicySettingsSchema } from '../src/org-policy.js';

// Copied from docs/specs/POLICY_AND_COST.md section 2.
const DOCUMENTED_DEFAULTS = {
  allowedTargetKinds: ['simulated', 'local_docker', 'aws'],
  allowedRegions: ['ap-south-1'],
  maxTtlHours: 72,
  maxLifetimeHours: 168,
  maxExtensionsPerEnvironment: 3,
  maxComponentSize: 's',
  allowedImages: [],
  maxHourlyCostUsd: '0.50',
  maxTotalCostUsd: '10',
  failOnUnknownCost: true,
  quotas: { maxActiveEnvironments: { simulated: 20, local_docker: 5, aws: 2 } },
  developersCanApproveLocalTargets: true,
  requireSeparateApprover: false,
  ai: { enabled: true, requestsPerHour: 20, tokensPerDay: 200000 },
};

describe('OrgPolicySettingsSchema', () => {
  it('applies exactly the documented defaults to an empty object', () => {
    expect(OrgPolicySettingsSchema.parse({})).toEqual(DOCUMENTED_DEFAULTS);
    expect(DEFAULT_ORG_POLICY).toEqual(DOCUMENTED_DEFAULTS);
  });

  it('does not share default arrays between parses', () => {
    const a = OrgPolicySettingsSchema.parse({});
    const b = OrgPolicySettingsSchema.parse({});
    a.allowedRegions.push('us-east-1');
    expect(b.allowedRegions).toEqual(['ap-south-1']);
  });

  it('keeps provided values and fills the rest with defaults', () => {
    const parsed = OrgPolicySettingsSchema.parse({
      maxTtlHours: 24,
      quotas: { maxActiveEnvironments: { aws: 0 } },
      ai: { enabled: false },
    });
    expect(parsed.maxTtlHours).toBe(24);
    expect(parsed.maxLifetimeHours).toBe(168);
    expect(parsed.quotas.maxActiveEnvironments).toEqual({ simulated: 20, local_docker: 5, aws: 0 });
    expect(parsed.ai).toEqual({ enabled: false, requestsPerHour: 20, tokensPerDay: 200000 });
  });

  it('accepts the boundary values of every documented range', () => {
    const edge = { maxTtlHours: 168, maxLifetimeHours: 336, maxExtensionsPerEnvironment: 10 };
    expect(OrgPolicySettingsSchema.safeParse(edge).success).toBe(true);
    expect(
      OrgPolicySettingsSchema.safeParse({
        maxTtlHours: 1,
        maxLifetimeHours: 1,
        maxExtensionsPerEnvironment: 0,
      }).success,
    ).toBe(true);
  });

  it.each([
    ['maxTtlHours below 1', { maxTtlHours: 0 }],
    ['maxTtlHours above 168', { maxTtlHours: 169 }],
    ['maxTtlHours fractional', { maxTtlHours: 1.5 }],
    ['maxLifetimeHours above 336', { maxLifetimeHours: 337 }],
    ['maxLifetimeHours below 1', { maxLifetimeHours: 0 }],
    ['maxExtensionsPerEnvironment above 10', { maxExtensionsPerEnvironment: 11 }],
    ['maxExtensionsPerEnvironment negative', { maxExtensionsPerEnvironment: -1 }],
    ['an unknown component size', { maxComponentSize: 'l' }],
    ['an unknown target kind', { allowedTargetKinds: ['gcp'] }],
    ['a numeric cost', { maxHourlyCostUsd: 0.5 }],
    ['a negative cost string', { maxTotalCostUsd: '-1' }],
    ['a negative quota', { quotas: { maxActiveEnvironments: { aws: -1 } } }],
    ['an unknown quota target', { quotas: { maxActiveEnvironments: { gcp: 1 } } }],
    ['negative AI tokens', { ai: { tokensPerDay: -1 } }],
    ['an unknown field', { maxLifetime: 5 }],
    ['an unknown nested field', { ai: { enabled: true, model: 'x' } }],
    ['a non-boolean flag', { failOnUnknownCost: 'yes' }],
  ])('rejects %s', (_label, value) => {
    expect(OrgPolicySettingsSchema.safeParse(value).success).toBe(false);
  });
});
