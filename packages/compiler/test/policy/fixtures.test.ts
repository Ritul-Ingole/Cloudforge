import { describe, expect, it } from 'vitest';
import { evaluateSpecPolicies } from '../../src/policy/registry.js';
import { policyInput, resultOf } from './helpers.js';

describe('T-POL-01: fixtures with the real parser and estimator', () => {
  it('T-POL-01: notes-aws-too-cheap.yaml denies P-COST-HOURLY-MAX', () => {
    const input = policyInput('notes-aws-too-cheap.yaml');
    expect(resultOf(input, 'P-COST-HOURLY-MAX')).toEqual({
      ruleId: 'P-COST-HOURLY-MAX',
      severity: 'deny',
      outcome: 'deny',
      message: 'Estimated $0.043698/h exceeds the limit $0.001/h.',
    });
    expect(
      evaluateSpecPolicies(input)
        .filter((r) => r.outcome === 'deny')
        .map((r) => r.ruleId),
    ).toEqual(['P-COST-HOURLY-MAX']);
  });

  it('T-POL-01: secret-literal.yaml warns P-SECRET-LITERAL with the key and the path from the parser', () => {
    const input = policyInput('secret-literal.yaml');
    expect(input.specWarnings.map((w) => w.code)).toEqual(['spec.secret_literal_suspected']);
    const r = resultOf(input, 'P-SECRET-LITERAL');
    expect(r).toMatchObject({ outcome: 'warn', message: 'Possible secret in plain env value: API_TOKEN.' });
    expect(r.path).toBe(input.specWarnings[0]?.path);
  });

  it('T-POL-01: an untrusted repository with builds denies P-TRUSTED-BUILD', () => {
    const input = policyInput('notes-local.yaml', { over: { repositoryTrustedForBuild: false } });
    expect(resultOf(input, 'P-TRUSTED-BUILD')).toMatchObject({
      outcome: 'deny',
      path: '/spec/components/0/build',
    });
  });

  it('T-POL-01: notes-local passes every rule except the public-exposure warning', () => {
    const results = evaluateSpecPolicies(policyInput('notes-local.yaml'));
    expect(results.filter((r) => r.outcome !== 'pass').map((r) => `${r.ruleId}:${r.outcome}`)).toEqual([
      'P-PUBLIC-EXPOSURE:warn',
    ]);
  });
});
