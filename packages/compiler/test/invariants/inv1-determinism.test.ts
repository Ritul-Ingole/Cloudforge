import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { canonicalJson } from '@cloudforge/core';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { compile } from '../../src/compile.js';
import { pricingFor } from '../../src/cost/pricing.js';
import { assertRuns } from '../arbitraries.js';
import { deepFreeze } from '../compile-helpers.js';
import { goldenInput } from '../fixtures/contexts.js';
import { fixtureSpec } from '../stages/helpers.js';

/** The golden spec families, each on its own target. */
const FAMILIES = [
  'notes-local.yaml',
  'notes-sim.yaml',
  'notes-aws.yaml',
  'notes-aws-too-cheap.yaml',
  'secret-literal.yaml',
];
const TIMEOUT = 120_000;

const decimal = fc
  .tuple(fc.nat({ max: 5 }), fc.nat({ max: 999_999 }))
  .map(([whole, fraction]) => `${String(whole)}.${String(fraction).padStart(6, '0')}`);

describe('INV-1: compile twice gives equal documents and digests', () => {
  for (const fixture of FAMILIES) {
    it(
      `T-CMP-02: INV-1 ${fixture}: 1,000 runs of a deep-frozen input with varied context (fixed seed)`,
      () => {
        const spec = fixtureSpec(fixture);
        assertRuns(
          fc.property(
            fc.record({
              profile: fc.constantFrom('minimal-cost' as const, 'balanced' as const),
              action: fc.constantFrom('create' as const, 'update' as const),
              ttl: fc.integer({ min: 1, max: 72 }),
              commit: fc.stringMatching(/^[0-9a-f]{40}$/),
              environmentId: fc.uuid(),
              maxHourly: decimal,
              failOnUnknownCost: fc.boolean(),
              orgVersion: fc.integer({ min: 1, max: 50 }),
              noPricing: fc.boolean(),
              trusted: fc.boolean(),
            }),
            (v) => {
              const varied = { ...spec, ttlHours: v.ttl };
              const base = goldenInput(varied, {
                requestedProfile: v.profile,
                action: v.action,
                commitSha: v.commit,
              });
              const input = deepFreeze({
                ...base,
                environment: { id: v.environmentId, name: 'notes-preview' },
                orgPolicy: {
                  version: v.orgVersion,
                  settings: {
                    ...DEFAULT_ORG_POLICY,
                    maxHourlyCostUsd: v.maxHourly,
                    failOnUnknownCost: v.failOnUnknownCost,
                  },
                },
                pricing: v.noPricing ? null : pricingFor(base.target.kind, varied.region),
                repositoryTrustedForBuild: v.trusted,
              });
              const first = compile(input);
              const second = compile(input);
              if (canonicalJson(first.document) !== canonicalJson(second.document)) return false;
              if (first.ok !== second.ok) return false;
              return !first.ok || !second.ok || first.planDigest === second.planDigest;
            },
          ),
          1000,
        );
      },
      TIMEOUT,
    );
  }
});
