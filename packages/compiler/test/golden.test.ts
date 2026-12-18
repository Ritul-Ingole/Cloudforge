import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { compile } from '../src/compile.js';
import { computePlanDigest } from '../src/document.js';
import type { PlanDocument } from '../src/document.js';
import { GOLDEN_CASES, goldenCaseInput } from './fixtures/contexts.js';

const goldenDir = path.resolve(import.meta.dirname, 'golden');
type GoldenFile = { planDigest: string | null; document: PlanDocument };
const readGolden = (name: string): GoldenFile =>
  JSON.parse(readFileSync(path.join(goldenDir, `${name}.plan.json`), 'utf8')) as GoldenFile;

describe('T-CMP-01: golden plan documents', () => {
  it('T-CMP-01: test/golden holds exactly the six expected *.plan.json files', () => {
    const files = readdirSync(goldenDir)
      .filter((f) => f.endsWith('.plan.json'))
      .sort();
    expect(files).toEqual([
      'notes-aws-too-cheap.plan.json',
      'notes-aws.balanced.plan.json',
      'notes-aws.plan.json',
      'notes-local.plan.json',
      'notes-sim.plan.json',
      'secret-literal.plan.json',
    ]);
    expect(GOLDEN_CASES.map((c) => `${c.name}.plan.json`).sort()).toEqual(files);
  });

  for (const c of GOLDEN_CASES) {
    it(`T-CMP-01: ${c.name} equals the compiler output (canonical JSON and digest)`, () => {
      const golden = readGolden(c.name);
      const result = compile(goldenCaseInput(c));
      if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues)}`);
      expect(canonicalJson(result.document)).toBe(canonicalJson(golden.document));
      expect(result.planDigest).toBe(golden.planDigest);
    });

    it(`T-CMP-01: ${c.name} stores the digest of its own document (null when infeasible)`, () => {
      const golden = readGolden(c.name);
      expect(golden.planDigest).toBe(
        golden.document.status === 'feasible' ? computePlanDigest(golden.document) : null,
      );
    });
  }
});

describe('T-CMP-01: what the goldens lock', () => {
  const doc = (name: string) => readGolden(name).document;

  it('notes-local follows COMPILER section 11', () => {
    const d = doc('notes-local');
    expect(d.status).toBe('feasible');
    expect(d.order).toEqual(['db', 'api', 'web']);
    expect(d.graph.edges).toEqual([
      { from: 'api', to: 'db', kinds: ['dependsOn', 'reference'], vias: ['DATABASE_URL'] },
      { from: 'web', to: 'api', kinds: ['dependsOn', 'reference'], vias: ['API_URL'] },
    ]);
    expect(d.selected.profile).toBe('minimal-cost');
    expect(d.selected.resolvedSizes).toEqual({ api: 'xs', db: 'xs', web: 'xs' });
    expect(d.alternatives.map((a) => [a.profile, a.resolvedSizes])).toEqual([
      ['balanced', { api: 's', db: 's', web: 's' }],
    ]);
    expect(d.selected.ir.resources.map((r) => r.address)).toEqual([
      'module.api.docker_container.this',
      'module.db.docker_container.this',
      'module.env.docker_network.this',
      'module.web.docker_container.this',
    ]);
    expect(d.selected.ir.secretsToMaterialize).toEqual([
      { secretKey: 'env:pg-db-password', kind: 'generated', name: 'pg-db-password' },
    ]);
    expect(d.selected.cost).toMatchObject({ status: 'exact', hourlyUsd: '0' });
    expect(d.explanations.some((e) => e.code === 'cost.local')).toBe(true);
    expect(d.selected.policy.filter((r) => r.outcome === 'deny')).toEqual([]);
  });

  it('notes-sim and notes-aws are feasible; notes-aws is provisional', () => {
    expect(doc('notes-sim').status).toBe('feasible');
    expect(doc('notes-aws').status).toBe('feasible');
    expect(doc('notes-aws').selected.cost.status).toBe('provisional');
  });

  it('notes-aws-too-cheap is infeasible because of P-COST-HOURLY-MAX', () => {
    const d = doc('notes-aws-too-cheap');
    expect(d.status).toBe('infeasible');
    expect(d.selected.infeasibleReasons).toEqual(['P-COST-HOURLY-MAX']);
  });

  it('secret-literal is feasible and carries the P-SECRET-LITERAL warning', () => {
    const d = doc('secret-literal');
    expect(d.status).toBe('feasible');
    expect(d.issues.map((i) => i.code)).toEqual(['spec.secret_literal_suspected']);
    expect(d.selected.policy.find((r) => r.ruleId === 'P-SECRET-LITERAL')?.outcome).toBe('warn');
  });

  it('notes-aws.balanced locks the requested profile: infeasible, no substitution, minimal-cost feasible', () => {
    const d = doc('notes-aws.balanced');
    expect(d.inputs.requestedProfile).toBe('balanced');
    expect(d.status).toBe('infeasible');
    expect(d.selected.profile).toBe('balanced');
    expect(d.selected.infeasibleReasons).toEqual(['P-COST-HOURLY-MAX']);
    expect(d.alternatives.map((a) => [a.profile, a.feasible])).toEqual([['minimal-cost', true]]);
    expect(readGolden('notes-aws.balanced').planDigest).toBeNull();
  });

  it('the goldens contain only synthetic values', () => {
    const text = GOLDEN_CASES.map((c) =>
      readFileSync(path.join(goldenDir, `${c.name}.plan.json`), 'utf8'),
    ).join('\n');
    expect(text).not.toMatch(/\b123456789012\b/);
    expect(text).not.toMatch(/AKIA[0-9A-Z]{12}/);
  });
});
