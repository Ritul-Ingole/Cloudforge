import type { ExecutionChangeSummary, NormalizedChange } from '@cloudforge/contracts';
import type { EnvironmentIR, IRResource } from '@cloudforge/compiler';
import { describe, expect, it } from 'vitest';
import { checkConformance, stripIndex } from '../src/index.js';

const resource = (address: string, over: Partial<IRResource> = {}): IRResource => ({
  address,
  type: 't',
  moduleInstance: 'm',
  moduleId: 'm',
  moduleVersion: '1',
  component: null,
  expectedAction: 'create',
  replaceAllowed: false,
  ...over,
});
const irOf = (...resources: IRResource[]) => ({ resources }) as unknown as EnvironmentIR;
const change = (address: string, actions: NormalizedChange['actions']): NormalizedChange => ({
  address,
  baseAddress: stripIndex(address),
  type: 't',
  actions,
  labels: {},
  keyAttributes: {},
});
const summaryOf = (...changes: NormalizedChange[]): ExecutionChangeSummary => ({
  terraformVersion: null,
  providerVersions: {},
  configDigest: 'a'.repeat(64),
  counts: { create: 0, update: 0, replace: 0, delete: 0, noop: 0 },
  changes,
  imageDigests: {},
});
const check = (ir: EnvironmentIR, ...changes: NormalizedChange[]) =>
  checkConformance(summaryOf(...changes), ir, 'create');

const RULE = 'module.env.aws_vpc_security_group_ingress_rule.public';
const KEY = 'web|203.0.113.4/32';

describe('stripIndex', () => {
  it.each([
    [`${RULE}["${KEY}"]`, RULE],
    ['a.b.c[0]', 'a.b.c'],
    ['a.b.c', 'a.b.c'],
    ['a.b["x]y"]', 'a.b'],
    ['a.b["q\\"uote"]', 'a.b'],
  ])('%s gives %s', (address, base) => {
    expect(stripIndex(address)).toBe(base);
  });
});

describe('checkConformance (POLICY_AND_COST 6.1)', () => {
  const ir = irOf(resource('a.x'), resource('b.x'));

  it('a create for every create resource conforms', () => {
    expect(check(ir, change('a.x', 'create'), change('b.x', 'create'))).toEqual({
      conforming: true,
      unexpected: [],
      missing: [],
      incompatible: [],
    });
  });

  it('reports a resource without a change as missing', () => {
    const report = check(ir, change('a.x', 'create'));
    expect(report).toMatchObject({ conforming: false, missing: ['b.x'], unexpected: [], incompatible: [] });
  });

  it('reports any change on an address the IR does not know as unexpected, a delete too', () => {
    const report = check(
      ir,
      change('a.x', 'create'),
      change('b.x', 'create'),
      change('z.x', 'create'),
      change('y.x', 'delete'),
    );
    expect(report.unexpected).toEqual([
      { address: 'y.x', actions: 'delete' },
      { address: 'z.x', actions: 'create' },
    ]);
    expect(report.conforming).toBe(false);
  });

  it('create allows only create', () => {
    const report = check(ir, change('a.x', 'update'), change('b.x', 'no-op'));
    expect(report.incompatible).toEqual([
      { address: 'a.x', expected: 'create', actual: 'update' },
      { address: 'b.x', expected: 'create', actual: 'no-op' },
    ]);
  });

  describe('update_or_noop', () => {
    const update = (replaceAllowed: boolean) =>
      irOf(resource('a.x', { expectedAction: 'update_or_noop', replaceAllowed }));

    it('allows no-op and update', () => {
      expect(check(update(false), change('a.x', 'no-op')).conforming).toBe(true);
      expect(check(update(false), change('a.x', 'update')).conforming).toBe(true);
    });

    it('a create is incompatible', () => {
      expect(check(update(false), change('a.x', 'create')).incompatible).toEqual([
        { address: 'a.x', expected: 'no-op|update', actual: 'create' },
      ]);
    });

    it('a replacement is allowed only when replaceAllowed', () => {
      expect(check(update(true), change('a.x', 'replace')).conforming).toBe(true);
      expect(check(update(false), change('a.x', 'replace')).incompatible).toEqual([
        { address: 'a.x', expected: 'no-op|update', actual: 'replace' },
      ]);
    });

    it('a delete of an IR resource is incompatible', () => {
      expect(check(update(true), change('a.x', 'delete')).incompatible).toEqual([
        { address: 'a.x', expected: 'no-op|update|replace', actual: 'delete' },
      ]);
    });

    it('a state-only resource that the update removes is unexpected', () => {
      const report = check(update(false), change('a.x', 'no-op'), change('old.x', 'delete'));
      expect(report).toMatchObject({
        conforming: false,
        unexpected: [{ address: 'old.x', actions: 'delete' }],
      });
    });
  });

  describe('for_each resources', () => {
    const each = irOf(resource(RULE, { forEachKeys: [KEY, 'web|198.51.100.1/32'] }));
    const full = (key: string) => `${RULE}["${key}"]`;

    it('matches the indexed addresses, with a key that holds a slash and a pipe', () => {
      const report = check(each, change(full(KEY), 'create'), change(full('web|198.51.100.1/32'), 'create'));
      expect(report.conforming).toBe(true);
    });

    it('a missing key is reported with its full indexed address', () => {
      const report = check(each, change(full(KEY), 'create'));
      expect(report.missing).toEqual([full('web|198.51.100.1/32')]);
      expect(report.unexpected).toEqual([]);
    });

    it('an extra key is unexpected', () => {
      const report = check(
        each,
        change(full(KEY), 'create'),
        change(full('web|198.51.100.1/32'), 'create'),
        change(full('web|192.0.2.9/32'), 'create'),
      );
      expect(report.unexpected).toEqual([{ address: full('web|192.0.2.9/32'), actions: 'create' }]);
      expect(report.missing).toEqual([]);
    });

    it('a change without an index for a for_each resource is unexpected and both keys are missing', () => {
      const report = check(each, change(RULE, 'create'));
      expect(report.unexpected).toEqual([{ address: RULE, actions: 'create' }]);
      expect(report.missing).toEqual([full('web|198.51.100.1/32'), full(KEY)]);
    });

    it('an indexed change for a resource without forEachKeys is unexpected', () => {
      const report = check(irOf(resource('a.x')), change('a.x[0]', 'create'));
      expect(report.unexpected).toEqual([{ address: 'a.x[0]', actions: 'create' }]);
      expect(report.missing).toEqual(['a.x']);
    });
  });

  it('lists everything in code-point order', () => {
    const report = check(irOf(resource('b.x'), resource('a.x'), resource('Z.x')));
    expect(report.missing).toEqual(['Z.x', 'a.x', 'b.x']);
  });
});
