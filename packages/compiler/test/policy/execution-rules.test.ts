import { TargetConfigSchema } from '@cloudforge/contracts';
import type { ExecutionChangeSummary, NormalizedChange } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import {
  EXECUTION_RULES,
  evaluateExecutionPolicies,
  replaceAllowedTypes,
  supportsLabelsTypes,
} from '../../src/policy/execution-rules.js';
import type { ExecutionPolicyInput } from '../../src/policy/execution-rules.js';
import { allowedResourceTypes } from '../../src/catalog/allowed-types.js';
import { awsConfig } from '../stages/inputs.js';

const ENV = '11111111-1111-4111-8111-111111111111';
const LABELS = { 'cloudforge.managed': 'true', 'cloudforge.env': ENV };

function change(over: Partial<NormalizedChange> & { address: string }): NormalizedChange {
  return {
    baseAddress: over.address,
    type: 'sim_container',
    actions: 'create',
    labels: LABELS,
    keyAttributes: {},
    ...over,
  };
}
function summaryOf(...changes: NormalizedChange[]): ExecutionChangeSummary {
  return {
    terraformVersion: null,
    providerVersions: {},
    configDigest: 'a'.repeat(64),
    counts: { create: 0, update: 0, replace: 0, delete: 0, noop: 0 },
    changes,
    imageDigests: {},
  };
}
const OK_REPORT = { conforming: true, unexpected: [], missing: [], incompatible: [] };

/** A passing simulated create plan; each test changes one thing. */
function input(over: Partial<ExecutionPolicyInput> = {}): ExecutionPolicyInput {
  return {
    kind: 'simulated',
    action: 'create',
    summary: summaryOf(change({ address: 'module.api.sim_container.this' })),
    conformance: OK_REPORT,
    ir: null,
    environmentId: ENV,
    targetConfig: TargetConfigSchema.parse({ kind: 'simulated' }),
    specRegion: null,
    allowedResourceTypes: allowedResourceTypes('simulated'),
    replaceAllowedTypes: replaceAllowedTypes('simulated'),
    supportsLabelsTypes: supportsLabelsTypes('simulated'),
    expectedLabels: LABELS,
    providerConfigKeys: [],
    ...over,
  };
}
const aws = (over: Partial<ExecutionPolicyInput> = {}): ExecutionPolicyInput =>
  input({
    kind: 'aws',
    targetConfig: awsConfig(),
    allowedResourceTypes: allowedResourceTypes('aws'),
    replaceAllowedTypes: replaceAllowedTypes('aws'),
    supportsLabelsTypes: supportsLabelsTypes('aws'),
    providerConfigKeys: ['aws'],
    ...over,
  });
const result = (i: ExecutionPolicyInput, id: string) => {
  const r = evaluateExecutionPolicies(i).find((x) => x.ruleId === id);
  if (r === undefined) throw new Error(`no result for ${id}`);
  return r;
};
const ingress = (cidr4: string | null, cidr6: string | null = null) =>
  change({
    address: 'module.env.aws_vpc_security_group_ingress_rule.public["web|x"]',
    type: 'aws_vpc_security_group_ingress_rule',
    keyAttributes: { cidr_ipv4: cidr4, cidr_ipv6: cidr6 },
  });

describe('T-POL-02: evaluateExecutionPolicies', () => {
  it('T-POL-02: returns one result per rule, eight rules, sorted by rule ID in code-point order', () => {
    const ids = evaluateExecutionPolicies(input()).map((r) => r.ruleId);
    expect(ids).toHaveLength(8);
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(ids).toEqual(EXECUTION_RULES.map((r) => r.id));
  });

  it('T-POL-02: a clean simulated plan passes every rule; skipped rules say "Not applicable: <reason>."', () => {
    const results = evaluateExecutionPolicies(input());
    expect(results.every((r) => r.outcome === 'pass' && r.severity === 'deny')).toBe(true);
    for (const r of results) expect(r.message).toMatch(/^(Passed\.|Not applicable: .+\.)$/);
    expect(result(input(), 'X-REGION').message).toBe('Not applicable: the target is not aws.');
    expect(result(input(), 'X-CONFORMANCE').message).toBe('Passed.');
  });

  it('T-POL-02: X-CONFORMANCE denies an unexpected resource and names its address', () => {
    const r = result(
      input({
        conformance: {
          conforming: false,
          unexpected: [{ address: 'sim_unexpected.extra', actions: 'create' }],
          missing: [],
          incompatible: [],
        },
      }),
      'X-CONFORMANCE',
    );
    expect(r.outcome).toBe('deny');
    expect(r.message).toContain('sim_unexpected.extra');
  });

  it('T-POL-02: X-CONFORMANCE denies missing and incompatible entries, and a null report', () => {
    const missing = result(
      input({ conformance: { ...OK_REPORT, conforming: false, missing: ['a.b'] } }),
      'X-CONFORMANCE',
    );
    expect(missing.message).toContain('missing: a.b');
    const incompatible = result(
      input({
        conformance: {
          ...OK_REPORT,
          conforming: false,
          incompatible: [{ address: 'a.c', expected: 'create', actual: 'update' }],
        },
      }),
      'X-CONFORMANCE',
    );
    expect(incompatible.message).toContain('a.c');
    expect(result(input({ conformance: null }), 'X-CONFORMANCE').outcome).toBe('deny');
  });

  it('T-POL-02: X-CONFORMANCE for a destroy plan is a pass with "Not applicable"', () => {
    const r = result(input({ action: 'destroy', conformance: null }), 'X-CONFORMANCE');
    expect(r).toMatchObject({ outcome: 'pass' });
    expect(r.message).toMatch(/^Not applicable: /);
  });

  it('T-POL-02: X-DESTROY-OWNERSHIP passes for owned deletes and denies a non-delete or a foreign label', () => {
    const owned = summaryOf(change({ address: 'a.b', actions: 'delete' }));
    expect(result(input({ action: 'destroy', summary: owned }), 'X-DESTROY-OWNERSHIP').outcome).toBe('pass');
    const create = summaryOf(change({ address: 'a.b', actions: 'create' }));
    const denied = result(input({ action: 'destroy', summary: create }), 'X-DESTROY-OWNERSHIP');
    expect(denied.outcome).toBe('deny');
    expect(denied.message).toContain('a.b');
    const foreign = summaryOf(
      change({ address: 'a.c', actions: 'delete', labels: { 'cloudforge.env': 'other' } }),
      change({ address: 'a.d', actions: 'delete', labels: {} }),
    );
    const f = result(input({ action: 'destroy', summary: foreign }), 'X-DESTROY-OWNERSHIP');
    expect(f.outcome).toBe('deny');
    expect(f.message).toContain('a.c, a.d');
    expect(result(input(), 'X-DESTROY-OWNERSHIP').message).toMatch(/^Not applicable: /);
  });

  it('T-POL-02: X-INGRESS-CIDRS allows an allowlisted CIDR and denies 0.0.0.0/0 and ::/0', () => {
    const ok = aws({ summary: summaryOf(ingress('203.0.113.4/32')) });
    expect(result(ok, 'X-INGRESS-CIDRS').outcome).toBe('pass');
    const other = aws({ summary: summaryOf(ingress('198.51.100.1/32')) });
    expect(result(other, 'X-INGRESS-CIDRS').outcome).toBe('deny');
    const v4 = aws({ summary: summaryOf(ingress('0.0.0.0/0')) });
    expect(result(v4, 'X-INGRESS-CIDRS').outcome).toBe('deny');
    const v6 = aws({ summary: summaryOf(ingress(null, '::/0')) });
    const denied = result(v6, 'X-INGRESS-CIDRS');
    expect(denied.outcome).toBe('deny');
    expect(denied.message).toContain('aws_vpc_security_group_ingress_rule.public');
  });

  it('T-POL-02: X-INGRESS-CIDRS allows a public CIDR only with allowPublicInternet, and skips non-aws targets', () => {
    const open = { ...awsConfig(), allowPublicInternet: true };
    const allowed = aws({ targetConfig: open, summary: summaryOf(ingress('0.0.0.0/0')) });
    expect(result(allowed, 'X-INGRESS-CIDRS').outcome).toBe('pass');
    expect(result(input({ summary: summaryOf(ingress('0.0.0.0/0')) }), 'X-INGRESS-CIDRS').message).toMatch(
      /^Not applicable: /,
    );
  });

  it('T-POL-02: X-LABELS-PRESENT denies a resource without the ownership labels or with a wrong value', () => {
    const missing = input({ summary: summaryOf(change({ address: 'a.nolabels', labels: {} })) });
    const r = result(missing, 'X-LABELS-PRESENT');
    expect(r.outcome).toBe('deny');
    expect(r.message).toContain('a.nolabels');
    const wrong = input({
      summary: summaryOf(change({ address: 'a.wrong', labels: { ...LABELS, 'cloudforge.env': 'x' } })),
    });
    expect(result(wrong, 'X-LABELS-PRESENT').outcome).toBe('deny');
    const noSupport = input({
      summary: summaryOf(change({ address: 'a.other', type: 'sim_other', labels: {} })),
    });
    expect(result(noSupport, 'X-LABELS-PRESENT').outcome).toBe('pass');
    expect(result(input({ action: 'destroy' }), 'X-LABELS-PRESENT').message).toMatch(/^Not applicable: /);
  });

  it('T-POL-02: X-NO-DATA-OR-FOREIGN-PROVIDERS denies a data source and a provider outside the target', () => {
    const data = input({ summary: summaryOf(change({ address: 'data.http.x', type: 'http' })) });
    expect(result(data, 'X-NO-DATA-OR-FOREIGN-PROVIDERS').outcome).toBe('deny');
    const nested = input({ summary: summaryOf(change({ address: 'module.env.data.aws_ami.x' })) });
    expect(result(nested, 'X-NO-DATA-OR-FOREIGN-PROVIDERS').outcome).toBe('deny');
    const foreign = input({ providerConfigKeys: ['aws'] });
    const r = result(foreign, 'X-NO-DATA-OR-FOREIGN-PROVIDERS');
    expect(r.outcome).toBe('deny');
    expect(r.message).toContain('aws');
    expect(result(aws({ providerConfigKeys: ['docker'] }), 'X-NO-DATA-OR-FOREIGN-PROVIDERS').outcome).toBe(
      'deny',
    );
    expect(result(aws(), 'X-NO-DATA-OR-FOREIGN-PROVIDERS').outcome).toBe('pass');
    const local = input({ kind: 'local_docker', providerConfigKeys: ['docker'] });
    expect(result(local, 'X-NO-DATA-OR-FOREIGN-PROVIDERS').outcome).toBe('pass');
  });

  it('T-POL-02: X-NO-UNEXPECTED-DELETE denies a delete in a create plan and a replacement on a type that forbids it', () => {
    const del = input({ summary: summaryOf(change({ address: 'a.gone', actions: 'delete' })) });
    const r = result(del, 'X-NO-UNEXPECTED-DELETE');
    expect(r.outcome).toBe('deny');
    expect(r.message).toContain('a.gone');
    const replaceNo = input({
      summary: summaryOf(change({ address: 'a.net', type: 'sim_network', actions: 'replace' })),
    });
    expect(result(replaceNo, 'X-NO-UNEXPECTED-DELETE').outcome).toBe('deny');
    const replaceYes = input({ summary: summaryOf(change({ address: 'a.c', actions: 'replace' })) });
    expect(result(replaceYes, 'X-NO-UNEXPECTED-DELETE').outcome).toBe('pass');
    expect(result(input({ action: 'destroy' }), 'X-NO-UNEXPECTED-DELETE').message).toMatch(
      /^Not applicable: /,
    );
  });

  it('T-POL-02: X-REGION denies a provider region that differs from the spec region', () => {
    const r = result(aws({ specRegion: 'us-east-1' }), 'X-REGION');
    expect(r.outcome).toBe('deny');
    expect(r.message).toContain('us-east-1');
    expect(result(aws({ specRegion: 'ap-south-1' }), 'X-REGION').outcome).toBe('pass');
    expect(result(aws({ specRegion: null }), 'X-REGION').outcome).toBe('pass');
  });

  it('T-POL-02: X-RESOURCE-TYPES denies a type outside the allow-list and names the type', () => {
    const bad = input({ summary: summaryOf(change({ address: 'a.x', type: 'docker_volume' })) });
    const r = result(bad, 'X-RESOURCE-TYPES');
    expect(r.outcome).toBe('deny');
    expect(r.message).toContain('docker_volume');
    expect(result(input(), 'X-RESOURCE-TYPES').outcome).toBe('pass');
    const destroy = input({ action: 'destroy', summary: summaryOf(change({ address: 'a.x', type: 'zzz' })) });
    expect(result(destroy, 'X-RESOURCE-TYPES').outcome).toBe('deny');
  });

  it('T-POL-02: a failure message never contains an attribute value', () => {
    const secret = 'hunter2-secret-value';
    const sneaky = change({
      address: 'a.x',
      type: 'docker_volume',
      keyAttributes: { password: secret },
      labels: { token: secret },
    });
    for (const r of evaluateExecutionPolicies(input({ summary: summaryOf(sneaky) })))
      expect(r.message).not.toContain(secret);
  });
});
