import { describe, expect, it } from 'vitest';
import { bindingDigest, buildApprovalBinding, canonicalMoney } from '../src/domain/approval-binding.js';
import type { ApprovalBinding } from '../src/domain/approval-binding.js';

type Input = Parameters<typeof buildApprovalBinding>[0];

const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function input(): Input {
  return {
    organizationId: ID(1),
    environment: { id: ID(2) },
    plan: {
      id: ID(3),
      planDigest: 'a'.repeat(64),
      commitSha: 'c'.repeat(40),
      compilerVersion: '1.0.0',
      catalogVersion: 'catalog-1',
      policyVersion: 'policy-1.v3',
      pricingVersion: 'pricing-1',
      costHourlyUsd: { toFixed: () => '0.040000' },
      costStatus: 'estimated',
    },
    executionPlan: { id: ID(4), executionPlanDigest: 'b'.repeat(64), artifactId: null },
    specRevision: { id: ID(5), specDigest: 'd'.repeat(64) },
    target: { id: ID(6), kind: 'simulated', configVersion: 2, liveEnabled: false },
    approver: { kind: 'user', id: ID(7) },
    ceiling: '5.50',
    approvedAt: new Date('2027-01-05T10:00:00.000Z'),
    expiresAt: new Date('2027-01-05T11:00:00.000Z'),
  };
}

describe('buildApprovalBinding', () => {
  it('copies every bound field and writes decimals as canonical strings and dates as ISO text', () => {
    expect(buildApprovalBinding(input())).toEqual({
      organizationId: ID(1),
      environmentId: ID(2),
      planId: ID(3),
      planDigest: 'a'.repeat(64),
      executionPlanId: ID(4),
      executionPlanDigest: 'b'.repeat(64),
      executionArtifactSha256: null,
      commitSha: 'c'.repeat(40),
      specRevisionId: ID(5),
      specDigest: 'd'.repeat(64),
      targetId: ID(6),
      targetKind: 'simulated',
      targetConfigVersion: 2,
      targetLiveEnabled: false,
      compilerVersion: '1.0.0',
      catalogVersion: 'catalog-1',
      policyVersion: 'policy-1.v3',
      pricingVersion: 'pricing-1',
      allowedOperation: 'apply',
      costCeilingUsdPerHour: '5.5',
      estimatedCostUsdPerHour: '0.04',
      costStatus: 'estimated',
      approver: { kind: 'user', id: ID(7) },
      approvedAt: '2027-01-05T10:00:00.000Z',
      expiresAt: '2027-01-05T11:00:00.000Z',
    });
  });

  it('keeps a null estimate for an unknown cost', () => {
    const i = input();
    i.plan.costHourlyUsd = null;
    i.plan.costStatus = 'unknown';
    expect(buildApprovalBinding(i)).toMatchObject({ estimatedCostUsdPerHour: null, costStatus: 'unknown' });
  });

  it('refuses a plan without a digest and an execution plan with a saved-plan artifact', () => {
    const noDigest = input();
    noDigest.plan.planDigest = null;
    expect(() => buildApprovalBinding(noDigest)).toThrow(/without a digest/);
    const artifact = input();
    artifact.executionPlan.artifactId = ID(9);
    expect(() => buildApprovalBinding(artifact)).toThrow(/saved-plan artifact/);
  });
});

describe('bindingDigest', () => {
  const base = buildApprovalBinding(input());

  it('is 64 hex characters, stable, and independent of key order', () => {
    const digest = bindingDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(bindingDigest(buildApprovalBinding(input()))).toBe(digest);
    expect(bindingDigest(Object.fromEntries(Object.entries(base).reverse()) as ApprovalBinding)).toBe(digest);
  });

  const changes: Record<keyof ApprovalBinding, unknown> = {
    organizationId: ID(11),
    environmentId: ID(12),
    planId: ID(13),
    planDigest: 'e'.repeat(64),
    executionPlanId: ID(14),
    executionPlanDigest: 'f'.repeat(64),
    executionArtifactSha256: '1'.repeat(64),
    commitSha: '2'.repeat(40),
    specRevisionId: ID(15),
    specDigest: '3'.repeat(64),
    targetId: ID(16),
    targetKind: 'aws',
    targetConfigVersion: 3,
    targetLiveEnabled: true,
    compilerVersion: '1.0.1',
    catalogVersion: 'catalog-2',
    policyVersion: 'policy-1.v4',
    pricingVersion: 'pricing-2',
    allowedOperation: 'destroy',
    costCeilingUsdPerHour: '6',
    estimatedCostUsdPerHour: '0.05',
    costStatus: 'exact',
    approver: { kind: 'api_key', id: ID(17) },
    approvedAt: '2027-01-05T10:00:01.000Z',
    expiresAt: '2027-01-05T11:00:01.000Z',
  };

  it.each(Object.keys(changes) as (keyof ApprovalBinding)[])('changes when %s changes', (field) => {
    const changed = { ...base, [field]: changes[field] } as ApprovalBinding;
    expect(bindingDigest(changed)).not.toBe(bindingDigest(base));
  });

  it('covers every field of the binding', () => {
    expect(Object.keys(changes).sort()).toEqual(Object.keys(base).sort());
  });
});

describe('canonicalMoney', () => {
  it('trims trailing zeros and keeps at most six decimals', () => {
    expect(canonicalMoney('5')).toBe('5');
    expect(canonicalMoney('5.500000')).toBe('5.5');
    expect(canonicalMoney('0.040000')).toBe('0.04');
    expect(canonicalMoney('0')).toBe('0');
    expect(canonicalMoney('0.0000004')).toBe('0');
  });
});
