import { describe, expect, it } from 'vitest';
import {
  CostEstimateSchema,
  DecimalStringSchema,
  DnsLabelSchema,
  EndpointSchema,
  IsoDateTimeSchema,
  IssueSchema,
  OperationExecuteMessageSchema,
  PolicyResultSchema,
  PrincipalRefSchema,
  UuidSchema,
} from '../src/index.js';

const UUID = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('scalar schemas', () => {
  it('accepts UUIDs and rejects other strings', () => {
    expect(ok(UuidSchema, UUID)).toBe(true);
    for (const bad of ['', 'abc', UUID.slice(1), `${UUID}0`]) expect(ok(UuidSchema, bad)).toBe(false);
  });

  it('accepts UTC timestamps ending in Z only', () => {
    expect(ok(IsoDateTimeSchema, '2027-01-05T10:22:31.123Z')).toBe(true);
    for (const bad of ['2027-01-05', '2027-01-05T10:22:31.123+02:00', '2027-01-05T10:22:31', 'yesterday']) {
      expect(ok(IsoDateTimeSchema, bad)).toBe(false);
    }
  });

  it('accepts decimal strings with at most six fraction digits', () => {
    for (const good of ['0', '10', '0.5', '0.012345', '123.000001'])
      expect(ok(DecimalStringSchema, good)).toBe(true);
    for (const bad of ['', '-1', '1e3', '1.', '.5', '1.1234567', '1,5', 0.5]) {
      expect(ok(DecimalStringSchema, bad)).toBe(false);
    }
  });

  it('accepts DNS labels of 2-32 characters starting with a letter', () => {
    for (const good of ['ab', 'notes-preview', `a${'b'.repeat(30)}c`])
      expect(ok(DnsLabelSchema, good)).toBe(true);
    for (const bad of ['a', '1abc', 'Abc', 'ab-', 'a_b', `a${'b'.repeat(31)}c`, '']) {
      expect(ok(DnsLabelSchema, bad)).toBe(false);
    }
  });
});

describe('object schemas', () => {
  it('validates issues and rejects unknown severities and fields', () => {
    expect(
      ok(IssueSchema, {
        code: 'spec.required',
        message: 'm',
        severity: 'error',
        path: '/a',
        meta: { x: [1] },
      }),
    ).toBe(true);
    expect(ok(IssueSchema, { code: 'c', message: 'm', severity: 'fatal' })).toBe(false);
    expect(ok(IssueSchema, { code: 'c', message: 'm', severity: 'warning', extra: 1 })).toBe(false);
  });

  it('validates principal references, including system principals without an id', () => {
    expect(ok(PrincipalRefSchema, { kind: 'user', id: UUID, displayName: 'Alice' })).toBe(true);
    expect(ok(PrincipalRefSchema, { kind: 'system', id: null, displayName: 'scheduler' })).toBe(true);
    expect(ok(PrincipalRefSchema, { kind: 'robot', id: null, displayName: 'x' })).toBe(false);
    expect(ok(PrincipalRefSchema, { kind: 'user', displayName: 'x' })).toBe(false);
  });

  it('validates endpoints (http only)', () => {
    expect(ok(EndpointSchema, { component: 'api', url: 'http://localhost:8080', protocol: 'http' })).toBe(
      true,
    );
    expect(ok(EndpointSchema, { component: 'api', url: 'https://x', protocol: 'https' })).toBe(false);
  });

  it('validates policy results', () => {
    const base = { ruleId: 'cost.max_hourly', severity: 'deny', outcome: 'deny', message: 'Too expensive' };
    expect(ok(PolicyResultSchema, base)).toBe(true);
    expect(ok(PolicyResultSchema, { ...base, path: '/spec' })).toBe(true);
    expect(ok(PolicyResultSchema, { ...base, outcome: 'fail' })).toBe(false);
    expect(ok(PolicyResultSchema, { ...base, ruleId: '' })).toBe(false);
  });

  it('validates cost estimates and keeps unknown costs null', () => {
    const estimate = {
      status: 'partial',
      hourlyUsd: '0.012345',
      totalUsd: null,
      oneTimeUsd: null,
      lineItems: [
        {
          resource: 'aws_ecs_service.api',
          dimension: 'vcpu',
          quantity: '0.25',
          unit: 'vcpu-hour',
          rateUsd: '0.04',
          hourlyUsd: '0.01',
          verified: true,
        },
        {
          resource: 'aws_nat',
          dimension: 'hours',
          quantity: '1',
          unit: 'h',
          rateUsd: null,
          hourlyUsd: null,
          verified: false,
        },
      ],
      assumptions: ['24h runtime'],
      pricingVersion: '2026-12-09',
    };
    expect(ok(CostEstimateSchema, estimate)).toBe(true);
    expect(ok(CostEstimateSchema, { ...estimate, status: 'guess' })).toBe(false);
    expect(ok(CostEstimateSchema, { ...estimate, hourlyUsd: 0.01 })).toBe(false);
    expect(ok(CostEstimateSchema, { ...estimate, hourlyUsd: '-1' })).toBe(false);
  });
});

describe('OperationExecuteMessageSchema', () => {
  const message = {
    messageType: 'operation.execute',
    schemaVersion: 1,
    operationId: UUID,
    organizationId: UUID,
    correlationId: UUID,
  };

  it('accepts the documented message', () => {
    expect(ok(OperationExecuteMessageSchema, message)).toBe(true);
  });

  it.each([
    ['another message type', { ...message, messageType: 'operation.cancel' }],
    ['another schema version', { ...message, schemaVersion: 2 }],
    ['a missing correlation id', { ...message, correlationId: undefined }],
    ['an extra field', { ...message, extra: true }],
    ['a non-UUID operation id', { ...message, operationId: 'op-1' }],
  ])('rejects %s', (_label, value) => {
    expect(ok(OperationExecuteMessageSchema, value)).toBe(false);
  });
});
