import type { ExecutionChangeSummary, NormalizedChange } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { computeExecutionPlanDigest } from '../src/index.js';

const change = (address: string, actions: NormalizedChange['actions'] = 'create'): NormalizedChange => ({
  address,
  baseAddress: address,
  type: 't',
  actions,
  labels: { 'cloudforge.env': 'e1' },
  keyAttributes: { name: address },
});

const base: ExecutionChangeSummary = {
  terraformVersion: '1.16.0',
  providerVersions: { docker: '4.5.0' },
  configDigest: 'a'.repeat(64),
  counts: { create: 3, update: 0, replace: 0, delete: 0, noop: 0 },
  changes: [change('a.x'), change('b.x'), change('c.x')],
  imageDigests: { api: 'sha256:' + '1'.repeat(64) },
};

describe('computeExecutionPlanDigest', () => {
  const digest = computeExecutionPlanDigest('simulated', base);

  it('is a 64-character hex string and the same on every call', () => {
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(computeExecutionPlanDigest('simulated', structuredClone(base))).toBe(digest);
  });

  it('does not depend on the order of the changes, and does not reorder its input', () => {
    const shuffled = {
      ...base,
      changes: [base.changes[2], base.changes[0], base.changes[1]],
    } as ExecutionChangeSummary;
    const before = shuffled.changes.map((c) => c.address);
    expect(computeExecutionPlanDigest('simulated', shuffled)).toBe(digest);
    expect(shuffled.changes.map((c) => c.address)).toEqual(before);
  });

  it('sorts by code point, not by locale', () => {
    const upperFirst = { ...base, changes: [change('Z.x'), change('a.x')] };
    const lowerFirst = { ...base, changes: [change('a.x'), change('Z.x')] };
    expect(computeExecutionPlanDigest('simulated', upperFirst)).toBe(
      computeExecutionPlanDigest('simulated', lowerFirst),
    );
  });

  it('ignores counts, terraform version and provider versions', () => {
    const other = {
      ...base,
      terraformVersion: null,
      providerVersions: {},
      counts: { create: 0, update: 0, replace: 0, delete: 0, noop: 0 },
    };
    expect(computeExecutionPlanDigest('simulated', other)).toBe(digest);
  });

  it.each([
    ['configDigest', { ...base, configDigest: 'b'.repeat(64) }],
    ['imageDigests', { ...base, imageDigests: { api: 'sha256:' + '2'.repeat(64) } }],
    ['a changed action', { ...base, changes: [change('a.x', 'update'), change('b.x'), change('c.x')] }],
    ['an added change', { ...base, changes: [...base.changes, change('d.x')] }],
  ])('changes when %s changes', (_name, summary) => {
    expect(computeExecutionPlanDigest('simulated', summary)).not.toBe(digest);
  });

  it('changes with the target kind', () => {
    expect(computeExecutionPlanDigest('local_docker', base)).not.toBe(digest);
    expect(computeExecutionPlanDigest('aws', base)).not.toBe(
      computeExecutionPlanDigest('local_docker', base),
    );
  });
});
