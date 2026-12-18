import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MODULE_CATALOG } from '../../src/catalog/catalog.js';
import { compile } from '../../src/compile.js';
import { pricingFor } from '../../src/cost/pricing.js';
import { computePlanDigest } from '../../src/document.js';
import { arbFlavor, arbNormalizedSpec, assertRuns } from '../arbitraries.js';
import { goldenInput } from '../fixtures/contexts.js';
import { fixtureSpec } from '../stages/helpers.js';

const FEASIBLE = ['notes-local.yaml', 'notes-sim.yaml', 'notes-aws.yaml', 'secret-literal.yaml'];

function digestOf(fixture: string, over: Parameters<typeof goldenInput>[1] = {}): string {
  const result = compile(goldenInput(fixtureSpec(fixture), over));
  if (!result.ok || result.planDigest === null) throw new Error(`${fixture}: no digest`);
  return result.planDigest;
}

describe('INV-9: every version field is part of the digest', () => {
  it.each(FEASIBLE)('T-CMP-09: a new catalog version changes the digest of %s', (fixture) => {
    const catalog = { ...MODULE_CATALOG, version: `${MODULE_CATALOG.version}.next` };
    expect(digestOf(fixture, { catalog })).not.toBe(digestOf(fixture));
  });

  it.each(FEASIBLE)('T-CMP-09: a new pricing version changes the digest of %s', (fixture) => {
    const spec = fixtureSpec(fixture);
    const kind = goldenInput(spec).target.kind;
    const current = pricingFor(kind, spec.region);
    if (current === null) throw new Error('missing pricing');
    expect(digestOf(fixture, { pricing: { ...current, version: `${current.version}.next` } })).not.toBe(
      digestOf(fixture),
    );
  });

  it.each(FEASIBLE)('T-CMP-09: a new org policy version changes the digest of %s', (fixture) => {
    const base = goldenInput(fixtureSpec(fixture));
    expect(digestOf(fixture, { orgPolicy: { ...base.orgPolicy, version: 2 } })).not.toBe(digestOf(fixture));
  });

  it.each(FEASIBLE)('T-CMP-09: a new compilerVersion changes the digest of %s (document copy)', (fixture) => {
    const result = compile(goldenInput(fixtureSpec(fixture)));
    if (!result.ok) throw new Error('compile failed');
    expect(computePlanDigest(result.document)).toBe(result.planDigest);
    expect(computePlanDigest({ ...result.document, compilerVersion: '1.0.1' })).not.toBe(result.planDigest);
  });

  it.each(FEASIBLE)('T-CMP-09: a new ruleset version changes the digest of %s (document copy)', (fixture) => {
    const result = compile(goldenInput(fixtureSpec(fixture)));
    if (!result.ok) throw new Error('compile failed');
    expect(computePlanDigest({ ...result.document, policyVersion: '1.0.1+org.1' })).not.toBe(
      result.planDigest,
    );
  });

  it('T-CMP-09: for generated specs each of the five version changes gives a different digest (fixed seed, 200 runs)', () => {
    assertRuns(
      fc.property(
        arbFlavor.chain((f) => arbNormalizedSpec(f)),
        (spec) => {
          const base = goldenInput(spec);
          const result = compile(base);
          if (!result.ok) return false;
          const digests = [
            computePlanDigest({ ...result.document, compilerVersion: '9.9.9' }),
            computePlanDigest({ ...result.document, policyVersion: '9.9.9+org.1' }),
            computePlanDigest(
              compile({ ...base, catalog: { ...base.catalog, version: 'next' } }).document as never,
            ),
            computePlanDigest(
              compile({ ...base, orgPolicy: { ...base.orgPolicy, version: 99 } }).document as never,
            ),
            computePlanDigest(
              compile({
                ...base,
                pricing: base.pricing === null ? null : { ...base.pricing, version: 'next' },
              }).document as never,
            ),
          ];
          const original = computePlanDigest(result.document);
          return new Set([original, ...digests]).size === 6;
        },
      ),
      200,
    );
    expect(MODULE_CATALOG.version).toMatch(/^\d{4}\.\d{2}\.\d+$/);
  });
});
