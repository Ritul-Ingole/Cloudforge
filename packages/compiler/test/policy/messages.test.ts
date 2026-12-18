import { describe, expect, it } from 'vitest';
import { Dec } from '../../src/cost/decimal.js';
import { list, render, usdLimit } from '../../src/policy/messages.js';
import { evaluateSpecPolicies } from '../../src/policy/registry.js';
import { policyInput, resultOf } from './helpers.js';

describe('render', () => {
  it('fills placeholders in one pass', () => {
    expect(render('{a} and {b} and {a}', { a: 'x', b: 'y' })).toBe('x and y and x');
  });

  it('keeps "$" sequences in values literally ("$1", "$&", "$$")', () => {
    expect(render('v={v}', { v: '$&' })).toBe('v=$&');
    expect(render('v={v}', { v: '$1' })).toBe('v=$1');
    expect(render('{a}{b}', { a: '$$', b: "$'" })).toBe("$$$'");
  });

  it('does not expand placeholders inside values', () => {
    expect(render('{a} {b}', { a: '{b}', b: 'x' })).toBe('{b} x');
  });

  it('throws when a value is missing', () => {
    expect(() => render('{a} {b}', { a: 'x' })).toThrow(/\{b\}/);
    expect(() => render('{toString}', {})).toThrow();
  });
});

describe('list and usdLimit', () => {
  it('lists are unique, sorted by code point and joined with ", "', () => {
    expect(list(['b', 'a', 'b', 'B', 'é'])).toBe('B, a, b, é');
  });

  it('prints a limit without rounding', () => {
    expect(usdLimit(Dec.parse('1.5'))).toBe('$1.5');
    expect(usdLimit(Dec.parse('10'))).toBe('$10');
    expect(usdLimit(Dec.parse('0.001'))).toBe('$0.001');
    expect(usdLimit(Dec.parse('0.123456789'))).toBe('$0.123456789');
  });
});

describe('exact cost messages', () => {
  it('limit "1.5" for the hourly rule', () => {
    const base = policyInput('notes-aws.yaml');
    const input = {
      ...base,
      spec: { ...base.spec, constraints: { maxHourlyCostUsd: null, maxTotalCostUsd: null } },
      cost: { ...base.cost, hourlyUsd: '2' },
      orgPolicy: { ...base.orgPolicy, maxHourlyCostUsd: '1.5' },
    };
    expect(resultOf(input, 'P-COST-HOURLY-MAX').message).toBe('Estimated $2/h exceeds the limit $1.5/h.');
  });

  it('limit "10" for the total rule', () => {
    const base = policyInput('notes-aws.yaml');
    const input = {
      ...base,
      spec: { ...base.spec, constraints: { maxHourlyCostUsd: null, maxTotalCostUsd: null } },
      cost: { ...base.cost, totalUsd: '11.25' },
      orgPolicy: { ...base.orgPolicy, maxTotalCostUsd: '10' },
    };
    expect(resultOf(input, 'P-COST-TOTAL-MAX').message).toBe('Estimated total $11.25 for 2 h exceeds $10.');
  });
});

describe('results shape', () => {
  it('has no "path" key on passes and no "path: undefined" anywhere', () => {
    for (const fixture of ['notes-aws.yaml', 'notes-local.yaml', 'secret-literal.yaml']) {
      for (const result of evaluateSpecPolicies(policyInput(fixture))) {
        if (result.outcome === 'pass') expect(Object.hasOwn(result, 'path')).toBe(false);
        expect(Object.values(result).includes(undefined)).toBe(false);
        expect(JSON.parse(JSON.stringify(result))).toEqual(result);
      }
    }
  });
});
