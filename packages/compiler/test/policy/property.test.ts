import { COST_STATUSES, TargetConfigSchema } from '@cloudforge/contracts';
import type { TargetKind } from '@cloudforge/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evaluateSpecPolicies } from '../../src/policy/registry.js';
import { SPEC_RULES } from '../../src/policy/registry.js';
import type { SpecPolicyInput } from '../../src/policy/types.js';
import { awsConfig } from '../stages/inputs.js';
import { assertProperty } from '../stages/helpers.js';
import { policyInput } from './helpers.js';

const decimal = fc
  .tuple(fc.nat({ max: 1000 }), fc.option(fc.nat({ max: 999_999 }), { nil: undefined }))
  .map(([whole, fraction]) =>
    fraction === undefined ? String(whole) : `${String(whole)}.${String(fraction).padStart(6, '0')}`,
  );
const kinds: TargetKind[] = ['simulated', 'local_docker', 'aws'];
const sizes = fc.constantFrom('xs' as const, 's' as const, 'm' as const);
const base = policyInput('notes-aws.yaml');

describe('T-POL-01: property', () => {
  it('T-POL-01: any structurally valid input gives 15 sorted results and never throws (fixed seed, 200 runs)', () => {
    assertProperty(
      fc.property(
        fc.record({
          kind: fc.constantFrom(...kinds),
          configKind: fc.constantFrom(...kinds),
          hourly: fc.option(decimal, { nil: null }),
          total: fc.option(decimal, { nil: null }),
          status: fc.constantFrom(...COST_STATUSES),
          orgHourly: decimal,
          orgTotal: decimal,
          specHourly: fc.option(decimal, { nil: null }),
          specTotal: fc.option(decimal, { nil: null }),
          failOnUnknownCost: fc.boolean(),
          ttl: fc.integer({ min: 1, max: 200 }),
          maxSize: sizes,
          resolved: fc.array(sizes, { maxLength: 4 }),
          region: fc.option(fc.constantFrom('ap-south-1', 'us-east-1'), { nil: null }),
          exposure: fc.array(fc.constantFrom('public' as const, 'internal' as const), {
            minLength: 3,
            maxLength: 3,
          }),
          trusted: fc.boolean(),
          cidrs: fc.constantFrom([], ['203.0.113.4/32'], ['0.0.0.0/0']),
          allowPublicInternet: fc.boolean(),
          warnings: fc.array(
            fc.constantFrom('/spec/components/0/env/A_TOKEN', '/spec/components/1/env/B~1C'),
            { maxLength: 3 },
          ),
        }),
        (s) => {
          const config =
            s.configKind === 'aws'
              ? { ...awsConfig(), ingressCidrs: [...s.cidrs], allowPublicInternet: s.allowPublicInternet }
              : TargetConfigSchema.parse({ kind: s.configKind });
          const input: SpecPolicyInput = {
            ...base,
            spec: {
              ...base.spec,
              region: s.region,
              ttlHours: s.ttl,
              constraints: { maxHourlyCostUsd: s.specHourly, maxTotalCostUsd: s.specTotal },
              components: base.spec.components.map((c, i) => ({ ...c, expose: s.exposure[i] ?? 'internal' })),
            },
            specWarnings: s.warnings.map((path) => ({
              code: 'spec.secret_literal_suspected',
              message: 'x',
              severity: 'warning',
              path,
            })),
            candidate: {
              ...base.candidate,
              resolvedSizes: Object.fromEntries(s.resolved.map((size, i) => [`c${String(i)}`, size])),
            },
            cost: { ...base.cost, status: s.status, hourlyUsd: s.hourly, totalUsd: s.total },
            orgPolicy: {
              ...base.orgPolicy,
              maxHourlyCostUsd: s.orgHourly,
              maxTotalCostUsd: s.orgTotal,
              failOnUnknownCost: s.failOnUnknownCost,
              maxComponentSize: s.maxSize,
            },
            target: { kind: s.kind, config },
            repositoryTrustedForBuild: s.trusted,
          };
          const results = evaluateSpecPolicies(input);
          const ids = results.map((r) => r.ruleId);
          return (
            ids.length === 15 &&
            ids.join() === SPEC_RULES.map((r) => r.id).join() &&
            results.every(
              (r) =>
                (r.outcome === 'pass' ? !Object.hasOwn(r, 'path') : r.outcome === r.severity) &&
                r.message.length > 0 &&
                !Object.values(r).includes(undefined),
            )
          );
        },
      ),
    );
    expect(true).toBe(true);
  });
});
