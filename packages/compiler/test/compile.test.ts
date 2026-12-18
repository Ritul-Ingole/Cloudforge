import { readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '@cloudforge/core';
import { parseSpecYaml } from '@cloudforge/spec';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MODULE_CATALOG } from '../src/catalog/catalog.js';
import { compile, secretLiteralWarnings } from '../src/compile.js';
import { compileOk, deepFreeze, fixtureInput, inputFor } from './compile-helpers.js';
import { ENV } from './stages/inputs.js';
import { assertProperty, component, fixtureSpec, specOf } from './stages/helpers.js';

describe('compile: worked example (notes-local, COMPILER section 11)', () => {
  const result = compileOk(fixtureInput('notes-local.yaml'));
  const doc = result.document;

  it('is feasible with a 64-hex digest, selected minimal-cost and one alternative', () => {
    expect(result.status).toBe('feasible');
    expect(result.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.selected.profile).toBe('minimal-cost');
    expect(doc.alternatives.map((a) => a.profile)).toEqual(['balanced']);
    expect(doc.inputs).toMatchObject({
      environmentId: ENV.id,
      environmentName: ENV.name,
      requestedProfile: 'minimal-cost',
      ttlHours: 4,
      region: null,
    });
  });

  it('has the documented edges, order and graph nodes', () => {
    expect(doc.order).toEqual(['db', 'api', 'web']);
    expect(doc.graph.edges).toEqual([
      { from: 'api', to: 'db', kinds: ['dependsOn', 'reference'], vias: ['DATABASE_URL'] },
      { from: 'web', to: 'api', kinds: ['dependsOn', 'reference'], vias: ['API_URL'] },
    ]);
    expect(doc.graph.nodes).toEqual([
      { id: 'api', label: 'api', type: 'container-service', expose: 'internal', size: 'xs', port: 8080 },
      { id: 'db', label: 'db', type: 'postgres', expose: 'internal', size: 'xs', port: 5432 },
      { id: 'web', label: 'web', type: 'container-service', expose: 'public', size: 'xs', port: 3000 },
    ]);
  });

  it('has the sizes of both profiles', () => {
    expect(doc.selected.resolvedSizes).toEqual({ api: 'xs', db: 'xs', web: 'xs' });
    expect(doc.alternatives[0]?.resolvedSizes).toEqual({ api: 's', db: 's', web: 's' });
  });

  it('has the four resources and the generated secret', () => {
    expect(doc.selected.ir.resources.map((r) => r.address)).toEqual([
      'module.api.docker_container.this',
      'module.db.docker_container.this',
      'module.env.docker_network.this',
      'module.web.docker_container.this',
    ]);
    expect(doc.selected.ir.secretsToMaterialize.map((s) => s.secretKey)).toEqual(['env:pg-db-password']);
  });

  it('has exact zero cost and the cost.local explanation', () => {
    expect(doc.selected.cost).toMatchObject({ status: 'exact', hourlyUsd: '0', totalUsd: '0' });
    expect(doc.explanations.find((e) => e.code === 'cost.local')?.text).toBe(
      'Local targets incur no cloud charges.',
    );
  });

  it('has no deny; the only non-pass result is the P-PUBLIC-EXPOSURE warning for web', () => {
    const nonPass = doc.selected.policy.filter((r) => r.outcome !== 'pass');
    expect(nonPass).toEqual([
      {
        ruleId: 'P-PUBLIC-EXPOSURE',
        severity: 'warn',
        outcome: 'warn',
        message: 'Public endpoints: web.',
        path: '/spec/components/2/expose',
      },
    ]);
    expect(doc.selected.infeasibleReasons).toEqual([]);
  });

  it('has the document versions', () => {
    expect(doc).toMatchObject({
      documentVersion: 1,
      compilerVersion: '1.0.0',
      catalogVersion: MODULE_CATALOG.version,
      policyVersion: '1.0.0+org.1',
      pricingVersion: 'local.2026-12-09',
    });
  });
});

describe('compile: feasibility and selection', () => {
  it('notes-aws-too-cheap is infeasible with P-COST-HOURLY-MAX and has no digest', () => {
    const result = compileOk(fixtureInput('notes-aws-too-cheap.yaml'));
    expect(result.status).toBe('infeasible');
    expect(result.planDigest).toBeNull();
    expect(result.document.selected.infeasibleReasons).toEqual(['P-COST-HOURLY-MAX']);
    expect(result.document.alternatives[0]?.infeasibleReasons).toEqual(['P-COST-HOURLY-MAX']);
  });

  it('T-CMP-08: a requested balanced profile over the cost limit is infeasible, minimal-cost is feasible and is not substituted', () => {
    const result = compileOk(fixtureInput('notes-aws.yaml', { requestedProfile: 'balanced' }));
    expect(result.status).toBe('infeasible');
    expect(result.planDigest).toBeNull();
    const { selected, alternatives } = result.document;
    expect(selected.profile).toBe('balanced');
    expect(selected.feasible).toBe(false);
    expect(selected.cost.hourlyUsd).toBe('0.132566');
    expect(selected.infeasibleReasons).toEqual(['P-COST-HOURLY-MAX']);
    expect(selected.policy.find((r) => r.ruleId === 'P-COST-HOURLY-MAX')?.message).toBe(
      'Estimated $0.132566/h exceeds the limit $0.1/h.',
    );
    expect(alternatives).toHaveLength(1);
    expect(alternatives[0]).toMatchObject({ profile: 'minimal-cost', feasible: true, infeasibleReasons: [] });
    expect(result.document.inputs.requestedProfile).toBe('balanced');
  });

  it('notes-aws minimal-cost is feasible (hourly 0.043698)', () => {
    const result = compileOk(fixtureInput('notes-aws.yaml'));
    expect(result.status).toBe('feasible');
    expect(result.document.selected.cost).toMatchObject({
      status: 'provisional',
      hourlyUsd: '0.043698',
      totalUsd: '0.1594',
    });
  });

  it('pricing null on aws denies P-COST-KNOWN and makes the plan infeasible', () => {
    const result = compileOk(fixtureInput('notes-aws.yaml', { pricing: null }));
    expect(result.status).toBe('infeasible');
    expect(result.document.pricingVersion).toBe('none');
    expect(result.document.selected.cost.status).toBe('unknown');
    expect(result.document.selected.infeasibleReasons).toEqual(['P-COST-KNOWN']);
  });
});

describe('compile: candidates that cannot be built', () => {
  const fiveLarge = () =>
    specOf(
      Array.from({ length: 5 }, (_, i) => ({
        ...component(`c${String(i)}`, { port: 8080 + i }),
        size: 'm' as const,
      })),
      { target: 'aws-sandbox', region: 'ap-south-1' },
    );

  it('compile.fargate_size_unavailable: infeasible, empty IR, unknown cost, only the order explanation', () => {
    const result = compileOk(inputFor(fiveLarge(), 'aws'));
    expect(result.status).toBe('infeasible');
    expect(result.planDigest).toBeNull();
    const { selected, issues, explanations, alternatives } = result.document;
    expect(selected).toMatchObject({
      profile: 'minimal-cost',
      feasible: false,
      infeasibleReasons: ['compile.fargate_size_unavailable'],
      resolvedSizes: {},
      aws: null,
      policy: [],
      scores: { costPerHourUsd: null, estimatedReadySeconds: 0, isolation: 0, parity: null },
    });
    expect(selected.ir).toMatchObject({ moduleInstances: [], resources: [], secretsToMaterialize: [] });
    expect(selected.ir.naming.prefix).toMatch(/^cf-notes-preview-/);
    expect(selected.ir.labels['cloudforge.managed']).toBe('true');
    expect(selected.cost).toMatchObject({
      status: 'unknown',
      hourlyUsd: null,
      totalUsd: null,
      oneTimeUsd: null,
      lineItems: [],
      assumptions: ['Cost not estimated because the candidate could not be built.'],
    });
    expect(issues.map((i) => i.code)).toEqual(['compile.fargate_size_unavailable']);
    expect(explanations.map((e) => e.code)).toEqual(['order']);
    expect(alternatives[0]?.feasible).toBe(false);
  });

  it('a failed expansion keeps the real sizes and aws task of the shell', () => {
    const catalog = {
      ...MODULE_CATALOG,
      modules: MODULE_CATALOG.modules.map((m) =>
        m.id === 'ld-network'
          ? {
              ...m,
              creates: Array.from({ length: 41 }, (_, i) => ({
                ...(m.creates[0] as (typeof m.creates)[number]),
                name: `extra_${String(i)}`,
              })),
            }
          : m,
      ),
    };
    const result = compileOk(fixtureInput('notes-local.yaml', { catalog }));
    expect(result.status).toBe('infeasible');
    expect(result.document.selected.infeasibleReasons).toEqual(['compile.too_many_resources']);
    expect(result.document.selected.resolvedSizes).toEqual({ api: 'xs', db: 'xs', web: 'xs' });
    expect(result.document.selected.ir.resources).toEqual([]);
    expect(result.document.issues.map((i) => i.code)).toEqual(['compile.too_many_resources']);
  });

  it('a failed alternative does not abort the requested profile', () => {
    // Three m components plus three auto ones: auto = xs fits a 4096-unit task, auto = s does not.
    const spec = specOf(
      [
        ...['m0', 'm1', 'm2'].map((n, i) => ({ ...component(n, { port: 8080 + i }), size: 'm' as const })),
        ...['a0', 'a1', 'a2'].map((n, i) => component(n, { port: 9080 + i })),
      ],
      { target: 'aws-sandbox', region: 'ap-south-1' },
    );
    const base = inputFor(spec, 'aws');
    const input = {
      ...base,
      orgPolicy: {
        ...base.orgPolicy,
        settings: { ...base.orgPolicy.settings, maxComponentSize: 'm' as const },
      },
    };
    const result = compileOk(input);
    expect(result.status).toBe('feasible');
    expect(result.document.selected).toMatchObject({ profile: 'minimal-cost', feasible: true });
    expect(result.document.alternatives[0]).toMatchObject({
      profile: 'balanced',
      feasible: false,
      infeasibleReasons: ['compile.fargate_size_unavailable'],
    });
    expect(result.document.issues).toEqual([]);
  });
});

describe('compile: rejected documents (no digest)', () => {
  it('a dependency cycle is rejected at resolve', () => {
    const result = compile(fixtureInput('notes-local.yaml', { spec: fixtureSpec('cycle.yaml') }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('resolve');
    expect(result.issues.map((i) => i.code)).toEqual(['compile.dependency_cycle']);
    expect(result.document.status).toBe('rejected');
    expect(Object.hasOwn(result, 'planDigest')).toBe(false);
    expect(Object.hasOwn(result.document, 'planDigest')).toBe(false);
    expect(result.document.compilerVersion).toBe('1.0.0');
  });

  it('a target mismatch is rejected at capability', () => {
    const base = fixtureInput('notes-local.yaml');
    const result = compile({ ...base, target: { ...base.target, name: 'other' } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('capability');
    expect(result.issues.map((i) => i.code)).toContain('compile.target_mismatch');
    expect(result.document.issues).toEqual(result.issues);
  });
});

describe('compile: spec warnings derived from the normalized spec', () => {
  it('secret-literal.yaml warns P-SECRET-LITERAL and the warning is in document.issues', () => {
    const result = compileOk(fixtureInput('secret-literal.yaml'));
    expect(result.status).toBe('feasible');
    expect(result.document.issues).toEqual([
      {
        path: '/spec/components/0/env/API_TOKEN',
        code: 'spec.secret_literal_suspected',
        message: '"API_TOKEN" looks like a secret; use secretRef instead of a literal value.',
        severity: 'warning',
      },
    ]);
    expect(result.document.selected.policy.find((r) => r.ruleId === 'P-SECRET-LITERAL')).toMatchObject({
      outcome: 'warn',
      message: 'Possible secret in plain env value: API_TOKEN.',
    });
  });

  it('matches the real parser (drift test): same code, message and severity; path differs only by the sorted index', () => {
    const text = readFileSync(
      path.resolve(import.meta.dirname, '../../../fixtures/specs/secret-literal.yaml'),
      'utf8',
    );
    const parsed = parseSpecYaml(text);
    if (!parsed.ok) throw new Error('fixture is invalid');
    const derived = secretLiteralWarnings(fixtureSpec('secret-literal.yaml'));
    expect(parsed.warnings).toHaveLength(1);
    expect(derived).toHaveLength(1);
    const [real, mine] = [parsed.warnings[0], derived[0]];
    expect({ code: mine?.code, message: mine?.message, severity: mine?.severity }).toEqual({
      code: real?.code,
      message: real?.message,
      severity: real?.severity,
    });
    expect(mine?.path?.split('/').slice(-2)).toEqual(real?.path?.split('/').slice(-2));
    // The parser indexes the YAML order (web, api, db: api is 1); compile indexes the name-sorted order (api is 0).
    expect(real?.path).toBe('/spec/components/1/env/API_TOKEN');
    expect(mine?.path).toBe('/spec/components/0/env/API_TOKEN');
  });

  it('ignores empty values, non-matching names, secretRefs and references', () => {
    const spec = specOf([
      component('a', {
        env: [
          { name: 'API_TOKEN', source: { kind: 'value', value: '' } },
          { name: 'PLAIN', source: { kind: 'value', value: 'x' } },
          { name: 'DB_PASSWORD', source: { kind: 'secretRef', secret: 'pw' } },
        ],
      }),
    ]);
    expect(secretLiteralWarnings(spec)).toEqual([]);
  });
});

describe('T-CMP-08: determinism and purity (INV-1 subset)', () => {
  it('INV-1: compile twice gives equal canonical documents and digests, and never mutates a deep-frozen input (fixed seed, 200 runs)', () => {
    const sizes = fc.constantFrom('auto' as const, 'xs' as const, 's' as const, 'm' as const);
    assertProperty(
      fc.property(
        fc.array(sizes, { minLength: 1, maxLength: 6 }),
        fc.constantFrom('simulated' as const, 'local_docker' as const, 'aws' as const),
        fc.constantFrom('minimal-cost' as const, 'balanced' as const),
        fc.integer({ min: 1, max: 24 }),
        (sizeList, kind, profile, ttl) => {
          const spec = {
            ...specOf(
              sizeList.map((size, i) => ({ ...component(`c${String(i)}`, { port: 8080 + i }), size })),
              kind === 'aws' ? { target: 'aws-sandbox', region: 'ap-south-1' } : {},
            ),
            ttlHours: ttl,
          };
          const input = deepFreeze(inputFor(spec, kind, { requestedProfile: profile }));
          const first = compile(input);
          const second = compile(input);
          const sameDigest = first.ok && second.ok && first.planDigest === second.planDigest;
          return (
            canonicalJson(first.document) === canonicalJson(second.document) && (!first.ok || sameDigest)
          );
        },
      ),
    );
  });
});
