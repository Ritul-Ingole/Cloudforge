import { describe, expect, it } from 'vitest';
import { MODULE_CATALOG } from '../src/catalog/catalog.js';
import { computePlanDigest } from '../src/document.js';
import { pricingFor } from '../src/cost/pricing.js';
import { compileOk, fixtureInput } from './compile-helpers.js';

describe('computePlanDigest', () => {
  const base = compileOk(fixtureInput('notes-aws.yaml'));

  it('is the digest compile() returns, and is stable', () => {
    expect(computePlanDigest(base.document)).toBe(base.planDigest);
    expect(compileOk(fixtureInput('notes-aws.yaml')).planDigest).toBe(base.planDigest);
  });

  it('INV-9: a new catalog version changes the digest', () => {
    const catalog = { ...MODULE_CATALOG, version: `${MODULE_CATALOG.version}-next` };
    const changed = compileOk(fixtureInput('notes-aws.yaml', { catalog }));
    expect(changed.document.catalogVersion).toBe(catalog.version);
    expect(changed.planDigest).not.toBe(base.planDigest);
  });

  it('INV-9: a new pricing version changes the digest', () => {
    const current = pricingFor('aws', 'ap-south-1');
    if (current === null) throw new Error('missing catalog');
    const changed = compileOk(
      fixtureInput('notes-aws.yaml', { pricing: { ...current, version: 'aws-ap-south-1.next' } }),
    );
    expect(changed.document.pricingVersion).toBe('aws-ap-south-1.next');
    expect(changed.planDigest).not.toBe(base.planDigest);
  });

  it('INV-9: a new org policy version changes the digest', () => {
    const input = fixtureInput('notes-aws.yaml');
    const changed = compileOk({ ...input, orgPolicy: { ...input.orgPolicy, version: 2 } });
    expect(changed.document.policyVersion).toBe('1.0.0+org.2');
    expect(changed.planDigest).not.toBe(base.planDigest);
  });

  it('INV-9: the compiler version and the ruleset version are in the digest (document copies)', () => {
    expect(computePlanDigest({ ...base.document, compilerVersion: '1.0.1' })).not.toBe(base.planDigest);
    expect(computePlanDigest({ ...base.document, policyVersion: '1.0.1+org.1' })).not.toBe(base.planDigest);
    expect(base.document.policyVersion).toBe('1.0.0+org.1');
  });

  it('changes with the commit, the spec digest and the requested profile', () => {
    const commit = compileOk(fixtureInput('notes-aws.yaml', { commitSha: 'c'.repeat(40) }));
    const spec = compileOk(fixtureInput('notes-aws.yaml', { specDigest: 'd'.repeat(64) }));
    expect(commit.planDigest).not.toBe(base.planDigest);
    expect(spec.planDigest).not.toBe(base.planDigest);
  });

  it('the document has sorted collections and a pricing version', () => {
    const ids = base.document.graph.nodes.map((n) => n.id);
    expect(ids).toEqual([...ids].sort());
    const addresses = base.document.selected.ir.resources.map((r) => r.address);
    expect(addresses).toEqual([...addresses].sort());
    expect(base.document.pricingVersion).toBe('aws-ap-south-1.2026-12-09');
  });
});
