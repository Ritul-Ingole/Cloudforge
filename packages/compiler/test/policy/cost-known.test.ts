import { describe, expect, it } from 'vitest';
import { pricingFor } from '../../src/cost/pricing.js';
import type { SpecPolicyInput } from '../../src/policy/types.js';
import { policyInput, resultOf } from './helpers.js';

const partialCatalog = () => {
  const catalog = pricingFor('aws', 'ap-south-1');
  if (catalog === null) throw new Error('missing catalog');
  const copy = structuredClone(catalog);
  delete copy.rates['codebuild.small_minute'];
  return copy;
};
const failOn = (input: SpecPolicyInput, failOnUnknownCost: boolean): SpecPolicyInput => ({
  ...input,
  orgPolicy: { ...input.orgPolicy, failOnUnknownCost },
});
const MESSAGE = 'Cost cannot be fully estimated for this target.';

describe('T-COST-03: P-COST-KNOWN with the real estimator', () => {
  const cases = [
    { name: 'unknown (no pricing catalog)', pricing: null, status: 'unknown' },
    { name: 'partial (one rate missing)', pricing: partialCatalog(), status: 'partial' },
  ] as const;

  for (const { name, pricing, status } of cases) {
    it(`T-COST-03: ${name} denies on aws with failOnUnknownCost`, () => {
      const input = policyInput('notes-aws.yaml', { pricing });
      expect(input.cost.status).toBe(status);
      expect(resultOf(failOn(input, true), 'P-COST-KNOWN')).toEqual({
        ruleId: 'P-COST-KNOWN',
        severity: 'deny',
        outcome: 'deny',
        message: MESSAGE,
      });
    });

    it(`T-COST-03: ${name} only warns on aws when failOnUnknownCost is false`, () => {
      const input = policyInput('notes-aws.yaml', { pricing });
      expect(resultOf(failOn(input, false), 'P-COST-KNOWN')).toMatchObject({
        severity: 'warn',
        outcome: 'warn',
        message: MESSAGE,
      });
    });

    it(`T-COST-03: ${name} only warns on a local target, even with failOnUnknownCost`, () => {
      const base = policyInput('notes-local.yaml');
      const input = failOn({ ...base, cost: { ...base.cost, status } }, true);
      expect(resultOf(input, 'P-COST-KNOWN')).toMatchObject({
        severity: 'warn',
        outcome: 'warn',
        message: MESSAGE,
      });
    });
  }

  it('T-COST-03: provisional and exact estimates pass (severity deny on aws, warn on local)', () => {
    expect(resultOf(policyInput('notes-aws.yaml'), 'P-COST-KNOWN')).toMatchObject({
      severity: 'deny',
      outcome: 'pass',
    });
    expect(resultOf(policyInput('notes-local.yaml'), 'P-COST-KNOWN')).toMatchObject({
      severity: 'warn',
      outcome: 'pass',
    });
  });
});
