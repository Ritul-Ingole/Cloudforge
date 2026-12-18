import { DEFAULT_ORG_POLICY, TargetConfigSchema, type Issue } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { evaluateSpecPolicies } from '../../src/policy/registry.js';
import { SPEC_RULES } from '../../src/policy/registry.js';
import type { SpecPolicyInput } from '../../src/policy/types.js';
import { awsConfig } from '../stages/inputs.js';
import { indexOf, patchComponent, policyInput, resultOf } from './helpers.js';

const aws = (over: Partial<SpecPolicyInput> = {}) => policyInput('notes-aws.yaml', { over });
const local = (over: Partial<SpecPolicyInput> = {}) => policyInput('notes-local.yaml', { over });
const org = (input: SpecPolicyInput, change: Partial<SpecPolicyInput['orgPolicy']>) => ({
  ...input,
  orgPolicy: { ...input.orgPolicy, ...change },
});
const withSpec = (input: SpecPolicyInput, change: Partial<SpecPolicyInput['spec']>) => ({
  ...input,
  spec: { ...input.spec, ...change },
});
const expectPass = (input: SpecPolicyInput, id: string, message = 'Passed.') => {
  const r = resultOf(input, id);
  expect({ outcome: r.outcome, message: r.message, path: r.path }).toEqual({
    outcome: 'pass',
    message,
    path: undefined,
  });
};

describe('T-POL-01: evaluateSpecPolicies', () => {
  it('T-POL-01: returns exactly one result per rule, sorted by rule ID, for aws and local', () => {
    for (const input of [aws(), local()]) {
      const results = evaluateSpecPolicies(input);
      expect(results.map((r) => r.ruleId)).toEqual(SPEC_RULES.map((r) => r.id));
      expect(results).toHaveLength(15);
    }
  });

  it('T-POL-01: the notes-aws minimal-cost baseline has only the expected warnings', () => {
    const outcomes = evaluateSpecPolicies(aws()).filter((r) => r.outcome !== 'pass');
    expect(outcomes.map((r) => `${r.ruleId}:${r.outcome}`)).toEqual([
      'P-COST-PROVISIONAL:warn',
      'P-PUBLIC-EXPOSURE:warn',
      'P-SPOT-INTERRUPTION:warn',
    ]);
  });
});

describe('T-POL-01: P-COST-HOURLY-MAX', () => {
  it('passes under the limit', () => {
    expectPass(aws(), 'P-COST-HOURLY-MAX');
  });
  it('denies over the spec limit with the exact message', () => {
    const input = withSpec(aws(), { constraints: { maxHourlyCostUsd: '0.001', maxTotalCostUsd: null } });
    expect(resultOf(input, 'P-COST-HOURLY-MAX')).toEqual({
      ruleId: 'P-COST-HOURLY-MAX',
      severity: 'deny',
      outcome: 'deny',
      message: 'Estimated $0.043698/h exceeds the limit $0.001/h.',
    });
  });
  it('passes when equal to the limit and denies one step above', () => {
    expectPass(
      withSpec(aws(), { constraints: { maxHourlyCostUsd: '0.043698', maxTotalCostUsd: null } }),
      'P-COST-HOURLY-MAX',
    );
    expect(resultOf(org(aws(), { maxHourlyCostUsd: '0.043697' }), 'P-COST-HOURLY-MAX').message).toBe(
      'Estimated $0.043698/h exceeds the limit $0.043697/h.',
    );
  });
  it('uses the smaller of the spec and org limits', () => {
    const specHigher = withSpec(org(aws(), { maxHourlyCostUsd: '0.01' }), {
      constraints: { maxHourlyCostUsd: '5', maxTotalCostUsd: null },
    });
    expect(resultOf(specHigher, 'P-COST-HOURLY-MAX').message).toBe(
      'Estimated $0.043698/h exceeds the limit $0.01/h.',
    );
  });
  it('is not applicable when the hourly cost is unknown', () => {
    const input = aws({ cost: { ...aws().cost, hourlyUsd: null } });
    expectPass(input, 'P-COST-HOURLY-MAX', 'Not applicable: hourly cost is unknown.');
  });
  it('still compares a partial estimate with a known hourly', () => {
    const base = aws();
    const input = withSpec(
      { ...base, cost: { ...base.cost, status: 'partial', totalUsd: null } },
      { constraints: { maxHourlyCostUsd: '0.001', maxTotalCostUsd: null } },
    );
    expect(resultOf(input, 'P-COST-HOURLY-MAX').outcome).toBe('deny');
  });
});

describe('T-POL-01: P-COST-TOTAL-MAX', () => {
  it('passes under the limit', () => {
    expectPass(aws(), 'P-COST-TOTAL-MAX');
  });
  it('denies over the spec limit with the exact message', () => {
    const input = withSpec(aws(), { constraints: { maxHourlyCostUsd: null, maxTotalCostUsd: '0.1' } });
    expect(resultOf(input, 'P-COST-TOTAL-MAX').message).toBe('Estimated total $0.1594 for 2 h exceeds $0.1.');
  });
  it('passes when equal to the limit', () => {
    expectPass(
      withSpec(aws(), { constraints: { maxHourlyCostUsd: null, maxTotalCostUsd: '0.1594' } }),
      'P-COST-TOTAL-MAX',
    );
  });
  it('is not applicable when the total is unknown', () => {
    const input = aws({ cost: { ...aws().cost, totalUsd: null } });
    expectPass(input, 'P-COST-TOTAL-MAX', 'Not applicable: total cost is unknown.');
  });
});

describe('T-POL-01: P-COST-PROVISIONAL', () => {
  it('warns on a provisional aws estimate', () => {
    expect(resultOf(aws(), 'P-COST-PROVISIONAL')).toEqual({
      ruleId: 'P-COST-PROVISIONAL',
      severity: 'warn',
      outcome: 'warn',
      message: 'Some rates are provisional (not verified for ap-south-1).',
    });
  });
  it('passes when the status is not provisional', () => {
    expectPass(aws({ cost: { ...aws().cost, status: 'estimated' } }), 'P-COST-PROVISIONAL');
  });
  it('is not applicable on a local target', () => {
    expectPass(local(), 'P-COST-PROVISIONAL', 'Not applicable: target is not aws.');
  });
});

describe('T-POL-01: P-DB-NOT-PUBLIC (security)', () => {
  it('denies a public postgres with the path of the first violator', () => {
    const base = aws();
    const input = withSpec(base, patchComponent(base.spec, 'db', { expose: 'public' }));
    expect(resultOf(input, 'P-DB-NOT-PUBLIC')).toEqual({
      ruleId: 'P-DB-NOT-PUBLIC',
      severity: 'deny',
      outcome: 'deny',
      message: 'Databases cannot be public.',
      path: `/spec/components/${String(indexOf(base.spec, 'db'))}/expose`,
    });
  });
  it('passes for an internal database and, vacuously, with no database', () => {
    expectPass(aws(), 'P-DB-NOT-PUBLIC');
    const base = aws();
    expectPass(
      withSpec(base, { components: base.spec.components.filter((c) => c.type !== 'postgres') }),
      'P-DB-NOT-PUBLIC',
    );
  });
});

describe('T-POL-01: P-IMAGE-ALLOWLIST (security)', () => {
  const withImages = (images: Record<string, string>, allowed: string[]) => {
    let input = aws();
    for (const [name, image] of Object.entries(images)) {
      input = withSpec(input, patchComponent(input.spec, name, { image, build: null }));
    }
    return org(input, { allowedImages: allowed });
  };
  it('denies images that are not allowlisted, in component order, with the first path', () => {
    const input = withImages({ api: 'nginx:1', web: 'redis:7' }, []);
    const web = indexOf(input.spec, 'web');
    const api = indexOf(input.spec, 'api');
    const names = web < api ? ['redis:7', 'nginx:1'] : ['nginx:1', 'redis:7'];
    const r = resultOf(input, 'P-IMAGE-ALLOWLIST');
    expect(r.outcome).toBe('deny');
    expect(r.message).toBe(names.map((n) => `Image ${n} is not in the organization allowlist.`).join(' '));
    expect(r.path).toBe(`/spec/components/${String(Math.min(web, api))}/image`);
  });
  it('passes when every image is allowlisted or there are no images', () => {
    expectPass(withImages({ api: 'nginx:1' }, ['nginx:1']), 'P-IMAGE-ALLOWLIST');
    expectPass(aws(), 'P-IMAGE-ALLOWLIST');
  });
  it('compares exact references only', () => {
    expect(resultOf(withImages({ api: 'nginx:1' }, ['nginx']), 'P-IMAGE-ALLOWLIST').outcome).toBe('deny');
  });
});

describe('T-POL-01: P-PUBLIC-EXPOSURE', () => {
  it('warns with the sorted names and the path of the first public component', () => {
    const base = aws();
    const input = withSpec(base, patchComponent(base.spec, 'api', { expose: 'public' }));
    const r = resultOf(input, 'P-PUBLIC-EXPOSURE');
    expect(r).toMatchObject({ severity: 'warn', outcome: 'warn', message: 'Public endpoints: api, web.' });
    expect(r.path).toBe(
      `/spec/components/${String(Math.min(indexOf(base.spec, 'api'), indexOf(base.spec, 'web')))}/expose`,
    );
  });
  it('passes when nothing is public', () => {
    const base = aws();
    expectPass(withSpec(base, patchComponent(base.spec, 'web', { expose: 'internal' })), 'P-PUBLIC-EXPOSURE');
  });
});

describe('T-POL-01: P-PUBLIC-INGRESS (security)', () => {
  const config = (change: Record<string, unknown>) =>
    ({ ...awsConfig(), ...change }) as ReturnType<typeof awsConfig>;
  const withConfig = (c: SpecPolicyInput['target']['config']) => aws({ target: { kind: 'aws', config: c } });
  it('passes with allowlisted CIDRs', () => {
    expectPass(aws(), 'P-PUBLIC-INGRESS');
  });
  it('denies empty CIDRs, with the path of the first public component', () => {
    const base = aws();
    const r = resultOf(withConfig(config({ ingressCidrs: [] })), 'P-PUBLIC-INGRESS');
    expect(r).toEqual({
      ruleId: 'P-PUBLIC-INGRESS',
      severity: 'deny',
      outcome: 'deny',
      message: 'AWS public endpoints need allowlisted ingress CIDRs.',
      path: `/spec/components/${String(indexOf(base.spec, 'web'))}/expose`,
    });
  });
  it('denies 0.0.0.0/0 unless allowPublicInternet', () => {
    expect(resultOf(withConfig(config({ ingressCidrs: ['0.0.0.0/0'] })), 'P-PUBLIC-INGRESS').outcome).toBe(
      'deny',
    );
    expectPass(
      withConfig(config({ ingressCidrs: ['0.0.0.0/0'], allowPublicInternet: true })),
      'P-PUBLIC-INGRESS',
    );
  });
  it('passes when nothing is public, even with no CIDRs', () => {
    const base = withConfig(config({ ingressCidrs: [] }));
    expectPass(withSpec(base, patchComponent(base.spec, 'web', { expose: 'internal' })), 'P-PUBLIC-INGRESS');
  });
  it('denies (fails closed) when an aws target carries a config of another kind', () => {
    const mismatch = aws({
      target: { kind: 'aws', config: TargetConfigSchema.parse({ kind: 'simulated' }) },
    });
    expect(resultOf(mismatch, 'P-PUBLIC-INGRESS').outcome).toBe('deny');
  });
  it('is not applicable on a non-aws target', () => {
    expectPass(local(), 'P-PUBLIC-INGRESS', 'Not applicable: target is not aws.');
  });
});

describe('T-POL-01: P-REGION-ALLOWED', () => {
  it('passes for ap-south-1', () => {
    expectPass(aws(), 'P-REGION-ALLOWED');
  });
  it('denies a region outside the org list, with the path', () => {
    const input = withSpec(aws(), { region: 'us-east-1' });
    expect(resultOf(input, 'P-REGION-ALLOWED')).toEqual({
      ruleId: 'P-REGION-ALLOWED',
      severity: 'deny',
      outcome: 'deny',
      message: 'Region us-east-1 is not allowed.',
      path: '/spec/region',
    });
  });
  it('needs the region in both the org list and the target list', () => {
    const orgOnly = withSpec(org(aws(), { allowedRegions: ['ap-south-1', 'us-east-1'] }), {
      region: 'us-east-1',
    });
    expect(resultOf(orgOnly, 'P-REGION-ALLOWED').outcome).toBe('deny');
    const targetOnly = org(aws(), { allowedRegions: ['eu-west-1'] });
    expect(resultOf(targetOnly, 'P-REGION-ALLOWED').outcome).toBe('deny');
  });
  it('denies a null region with "(none)"', () => {
    expect(resultOf(withSpec(aws(), { region: null }), 'P-REGION-ALLOWED').message).toBe(
      'Region (none) is not allowed.',
    );
  });
  it('denies (fails closed) a config of another kind, and is not applicable on local', () => {
    const mismatch = aws({
      target: { kind: 'aws', config: TargetConfigSchema.parse({ kind: 'local_docker' }) },
    });
    expect(resultOf(mismatch, 'P-REGION-ALLOWED').outcome).toBe('deny');
    expectPass(local(), 'P-REGION-ALLOWED', 'Not applicable: target is not aws.');
  });
});

describe('T-POL-01: P-SECRET-LITERAL', () => {
  const warning = (path: string | undefined, code = 'spec.secret_literal_suspected'): Issue => ({
    code,
    message: 'x',
    severity: 'warning',
    ...(path === undefined ? {} : { path }),
  });
  it('passes with no warnings and ignores other codes', () => {
    expectPass(local(), 'P-SECRET-LITERAL');
    expectPass(
      local({ specWarnings: [warning('/spec/components/0/env/A_TOKEN', 'spec.other')] }),
      'P-SECRET-LITERAL',
    );
  });
  it('warns with unique sorted keys and the first warning path (given order)', () => {
    const input = local({
      specWarnings: [
        warning('/spec/components/2/env/Z_TOKEN'),
        warning('/spec/components/1/env/A_TOKEN'),
        warning('/spec/components/3/env/A_TOKEN'),
      ],
    });
    expect(resultOf(input, 'P-SECRET-LITERAL')).toEqual({
      ruleId: 'P-SECRET-LITERAL',
      severity: 'warn',
      outcome: 'warn',
      message: 'Possible secret in plain env value: A_TOKEN, Z_TOKEN.',
      path: '/spec/components/2/env/Z_TOKEN',
    });
  });
  it('unescapes JSON pointer segments (~1 first, then ~0)', () => {
    const input = local({ specWarnings: [warning('/spec/components/0/env/A~1B~0C'), warning('/x/~01')] });
    expect(resultOf(input, 'P-SECRET-LITERAL').message).toBe(
      'Possible secret in plain env value: A/B~C, ~1.',
    );
  });
  it('uses "(unknown)" for a warning without a path and omits the path key', () => {
    const r = resultOf(local({ specWarnings: [warning(undefined)] }), 'P-SECRET-LITERAL');
    expect(r.message).toBe('Possible secret in plain env value: (unknown).');
    expect(Object.hasOwn(r, 'path')).toBe(false);
  });
});

describe('T-POL-01: P-SIZE-MAX', () => {
  it('passes at the limit (s with max s)', () => {
    expectPass(policyInput('notes-aws.yaml', { profile: 'balanced' }), 'P-SIZE-MAX');
  });
  it('denies sizes above the max, in component order, with the first path', () => {
    const base = policyInput('notes-aws.yaml', { profile: 'balanced' });
    const input = org(base, { maxComponentSize: 'xs' });
    const message = base.spec.components.map((c) => `Size s of ${c.name} exceeds xs.`).join(' ');
    expect(resultOf(input, 'P-SIZE-MAX')).toEqual({
      ruleId: 'P-SIZE-MAX',
      severity: 'deny',
      outcome: 'deny',
      message,
      path: '/spec/components/0/size',
    });
  });
  it('ranks xs < s < m', () => {
    const base = aws();
    const input = { ...base, candidate: { ...base.candidate, resolvedSizes: { web: 'm' as const } } };
    expect(resultOf(input, 'P-SIZE-MAX').message).toBe('Size m of web exceeds s.');
  });
  it('skips components without a resolved size', () => {
    const base = aws();
    expectPass({ ...base, candidate: { ...base.candidate, resolvedSizes: {} } }, 'P-SIZE-MAX');
  });
});

describe('T-POL-01: P-SPOT-INTERRUPTION', () => {
  it('warns on FARGATE_SPOT', () => {
    expect(resultOf(aws(), 'P-SPOT-INTERRUPTION')).toEqual({
      ruleId: 'P-SPOT-INTERRUPTION',
      severity: 'warn',
      outcome: 'warn',
      message: 'Fargate Spot tasks can be interrupted.',
    });
  });
  it('passes on on-demand and is not applicable on local', () => {
    expectPass(policyInput('notes-aws.yaml', { profile: 'balanced' }), 'P-SPOT-INTERRUPTION');
    expectPass(local(), 'P-SPOT-INTERRUPTION', 'Not applicable: target is not aws.');
  });
});

describe('T-POL-01: P-TARGET-KIND-ALLOWED', () => {
  it('passes when the kind is allowed', () => {
    expectPass(aws(), 'P-TARGET-KIND-ALLOWED');
  });
  it('denies a kind that is not allowed, with the path', () => {
    expect(resultOf(org(aws(), { allowedTargetKinds: ['simulated'] }), 'P-TARGET-KIND-ALLOWED')).toEqual({
      ruleId: 'P-TARGET-KIND-ALLOWED',
      severity: 'deny',
      outcome: 'deny',
      message: 'Target kind aws is not allowed by policy.',
      path: '/spec/target',
    });
  });
});

describe('T-POL-01: P-TRUSTED-BUILD (security)', () => {
  it('denies an untrusted repository with builds, with the first build path', () => {
    const base = aws();
    const r = resultOf({ ...base, repositoryTrustedForBuild: false }, 'P-TRUSTED-BUILD');
    expect(r).toEqual({
      ruleId: 'P-TRUSTED-BUILD',
      severity: 'deny',
      outcome: 'deny',
      message: 'Builds require a repository trusted by an owner.',
      path: `/spec/components/${String(base.spec.components.findIndex((c) => c.build !== null))}/build`,
    });
  });
  it('passes when trusted', () => {
    expectPass(aws(), 'P-TRUSTED-BUILD');
  });
  it('is not applicable without a build component, even when untrusted', () => {
    const base = aws();
    const noBuilds = withSpec(base, {
      components: base.spec.components.map((c) => ({ ...c, build: null })),
    });
    expectPass(
      { ...noBuilds, repositoryTrustedForBuild: false },
      'P-TRUSTED-BUILD',
      'Not applicable: no component has a build.',
    );
  });
});

describe('T-POL-01: P-TTL-MAX', () => {
  it('passes at the limit and denies one hour above', () => {
    expectPass(withSpec(org(aws(), { maxTtlHours: 2 }), {}), 'P-TTL-MAX');
    expect(resultOf(org(aws(), { maxTtlHours: 1 }), 'P-TTL-MAX')).toEqual({
      ruleId: 'P-TTL-MAX',
      severity: 'deny',
      outcome: 'deny',
      message: 'TTL 2 h exceeds 1 h.',
      path: '/spec/ttl/hours',
    });
  });
  it('uses the default org maximum of 72 h', () => {
    expect(resultOf(withSpec(aws(), { ttlHours: 73 }), 'P-TTL-MAX').message).toBe('TTL 73 h exceeds 72 h.');
    expect(DEFAULT_ORG_POLICY.maxTtlHours).toBe(72);
  });
});
