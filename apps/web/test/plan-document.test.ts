import { describe, expect, it } from 'vitest';
import {
  blockingIssues,
  canOfferApproval,
  ceilingProblem,
  compareDecimals,
  decimalToMicros,
  formatUsd,
  parseCost,
  parsePlanDocument,
} from '../src/lib/plan-document';
import { makePlan, makeRejectedPlan } from './plans-fixtures';

describe('parsePlanDocument with real captured plans', () => {
  it('reads the graph, the selected candidate, the alternatives and the explanations', () => {
    const parsed = parsePlanDocument(makePlan().document);
    expect(parsed.status).toBe('feasible');
    expect(parsed.inputs).toMatchObject({ action: 'create', targetKind: 'simulated', ttlHours: 24 });
    expect(parsed.graph?.nodes.map((n) => n.id)).toEqual(['api', 'db', 'web']);
    expect(parsed.graph?.edges).toContainEqual({
      from: 'api',
      to: 'db',
      kinds: ['dependsOn', 'reference'],
      vias: ['DATABASE_URL'],
    });
    expect(parsed.selected?.profile).toBe('minimal-cost');
    expect(parsed.selected?.cost).toMatchObject({ status: 'exact', hourlyUsd: '0', totalUsd: '0' });
    expect(parsed.selected?.policy.length).toBeGreaterThan(3);
    expect(parsed.selected?.scores.parity).toBeNull();
    expect(parsed.selected?.resources.map((r) => r.moduleInstance)).toContain('db');
    expect(parsed.explanations.some((e) => e.code === 'size.auto')).toBe(true);
  });

  it('reads the denied rule of a rejected plan as a blocking issue with its YAML path', () => {
    const parsed = parsePlanDocument(makeRejectedPlan().document);
    expect(parsed.status).toBe('infeasible');
    expect(blockingIssues(parsed)).toContainEqual({
      code: 'P-IMAGE-ALLOWLIST',
      message: 'Image nginx:1.27 is not in the organization allowlist.',
      path: '/spec/components/0/image',
    });
  });
});

describe('parsePlanDocument is tolerant', () => {
  it('gives empty sections for a document that is not an object', () => {
    for (const bad of [null, 'x', 3, [], undefined]) {
      expect(parsePlanDocument(bad)).toEqual({
        status: null,
        inputs: null,
        graph: null,
        selected: null,
        alternatives: [],
        issues: [],
        explanations: [],
      });
    }
  });

  it('drops malformed parts and keeps the rest', () => {
    const parsed = parsePlanDocument({
      status: 'feasible',
      graph: {
        nodes: [{ id: 'a' }, 7, { label: 'no id' }],
        edges: [{ from: 'a' }, { from: 'a', to: 'a', vias: [1, 'X'] }],
      },
      selected: {
        profile: 'balanced',
        cost: { status: 'melting' },
        policy: [3, { ruleId: 'R', outcome: 'deny', severity: 'deny' }],
      },
      alternatives: [null, { profile: 'x', feasible: true }],
      explanations: [{ text: 'ok' }, { code: 'no text' }],
    });
    expect(parsed.graph?.nodes).toHaveLength(1);
    expect(parsed.graph?.edges).toEqual([{ from: 'a', to: 'a', kinds: [], vias: ['X'] }]);
    expect(parsed.selected?.cost).toBeNull();
    expect(parsed.selected?.policy).toHaveLength(1);
    expect(parsed.alternatives).toHaveLength(1);
    expect(parsed.explanations).toEqual([{ subject: '', code: '', text: 'ok' }]);
  });

  it('never turns an unknown amount into zero', () => {
    const cost = parseCost({
      status: 'partial',
      hourlyUsd: null,
      totalUsd: 5,
      oneTimeUsd: 'abc',
      lineItems: [{ hourlyUsd: undefined, rateUsd: null }],
    });
    expect(cost?.hourlyUsd).toBeNull();
    expect(cost?.totalUsd).toBeNull();
    expect(cost?.oneTimeUsd).toBeNull();
    expect(cost?.lineItems[0]).toMatchObject({ hourlyUsd: null, rateUsd: null, verified: false });
  });
});

describe('decimals are compared as text, not floats', () => {
  it('converts to millionths', () => {
    expect(decimalToMicros('0')).toBe(0n);
    expect(decimalToMicros('0.000001')).toBe(1n);
    expect(decimalToMicros('12.5')).toBe(12_500_000n);
    expect(decimalToMicros('1.1234567')).toBeNull();
    expect(decimalToMicros('-1')).toBeNull();
    expect(decimalToMicros('1e3')).toBeNull();
  });

  it('compares what a float gets wrong', () => {
    expect(compareDecimals('0.1', '0.10')).toBe(0);
    expect(compareDecimals('0.30', '0.3')).toBe(0);
    expect(compareDecimals('0.000001', '0')).toBe(1);
    expect(compareDecimals('999999.999999', '999999.999998')).toBe(1);
    expect(compareDecimals('0.0416', '0.04166')).toBe(-1);
    expect(compareDecimals('x', '1')).toBeNull();
  });

  it('formats money with at least two digits and no padding zeros beyond that', () => {
    expect(formatUsd('0')).toBe('$0.00');
    expect(formatUsd('0.04')).toBe('$0.04');
    expect(formatUsd('0.0416')).toBe('$0.0416');
    expect(formatUsd('0.100000')).toBe('$0.10');
    expect(formatUsd('12')).toBe('$12.00');
  });

  it('only lets the ceiling be raised above the estimate', () => {
    expect(ceilingProblem('0.05', '0.05')).toBeNull();
    expect(ceilingProblem('0.050000', '0.05')).toBeNull();
    expect(ceilingProblem('0.07', '0.05')).toBeNull();
    expect(ceilingProblem('0.049999', '0.05')).toMatch(/below the estimate of \$0\.05/);
    expect(ceilingProblem('0', '0.000001')).toMatch(/below the estimate/);
    expect(ceilingProblem('0', null)).toBeNull();
    expect(ceilingProblem('', null)).toMatch(/Enter an amount/);
    expect(ceilingProblem('-1', null)).toMatch(/Enter an amount/);
    expect(ceilingProblem('1234567', null)).toMatch(/Enter an amount/);
    expect(ceilingProblem('0.1234567', null)).toMatch(/Enter an amount/);
  });
});

describe('canOfferApproval', () => {
  it('offers local and simulated approval to developers, admins and owners, never to viewers', () => {
    for (const kind of ['simulated', 'local_docker'] as const) {
      expect(canOfferApproval('developer', kind)).toBe(true);
      expect(canOfferApproval('admin', kind)).toBe(true);
      expect(canOfferApproval('owner', kind)).toBe(true);
      expect(canOfferApproval('viewer', kind)).toBe(false);
    }
  });

  it('offers AWS approval to owners and admins only', () => {
    expect(canOfferApproval('owner', 'aws')).toBe(true);
    expect(canOfferApproval('admin', 'aws')).toBe(true);
    expect(canOfferApproval('developer', 'aws')).toBe(false);
    expect(canOfferApproval('viewer', 'aws')).toBe(false);
  });
});
