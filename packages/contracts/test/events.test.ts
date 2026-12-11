import { describe, expect, it } from 'vitest';
import { EVENT_DATA_SCHEMAS, EVENT_TYPES, EventEnvelopeSchema } from '../src/events.js';
import type { EventType } from '../src/events.js';

const U = (n: number) => `0193f6a2-7c1e-7b11-9d7e-${String(n).padStart(12, '0')}`;
const AT = '2027-01-05T10:22:31.123Z';
const USER = { kind: 'user', id: U(9), displayName: 'Alice' };

/** One valid `data` sample per event type; the Record type forces a sample for every type. */
const SAMPLES: Record<EventType, Record<string, unknown>> = {
  'repository.connected': { repositoryId: U(1), provider: 'github', fullName: 'acme/notes' },
  'repository.disconnected': { repositoryId: U(1) },
  'analysis.completed': {
    analysisId: U(2),
    projectId: U(3),
    status: 'succeeded',
    componentCount: 2,
    errorCode: null,
  },
  'environment.created': {
    environmentId: U(4),
    projectId: U(3),
    name: 'notes-preview',
    targetKind: 'simulated',
    ref: { type: 'pull_request', name: '42' },
    expiresAt: AT,
  },
  'environment.status_changed': {
    environmentId: U(4),
    from: 'pending',
    to: 'provisioning',
    operationId: U(5),
    reason: null,
  },
  'environment.ready': {
    environmentId: U(4),
    planId: U(6),
    commitSha: 'a'.repeat(40),
    endpoints: [{ component: 'api', url: 'http://localhost:8080', protocol: 'http' }],
  },
  'environment.failed': { environmentId: U(4), operationId: U(5), failureCode: 'TF_APPLY_FAILED' },
  'environment.needs_intervention': {
    environmentId: U(4),
    operationId: null,
    reason: 'reconcile undetermined',
  },
  'environment.delete_requested': { environmentId: U(4), reason: 'ttl', requestedBy: USER },
  'environment.deleted': { environmentId: U(4) },
  'environment.expiry_extended': { environmentId: U(4), expiresAt: AT, extensionCount: 1 },
  'environment.update_available': { environmentId: U(4), latestCommitSha: 'b'.repeat(40) },
  'plan.created': {
    planId: U(6),
    environmentId: U(4),
    status: 'compiled',
    planDigest: 'sha256:abc',
    costStatus: 'estimated',
  },
  'plan.status_changed': {
    planId: U(6),
    environmentId: U(4),
    from: 'compiled',
    to: 'preparing',
    reason: null,
  },
  'plan.awaiting_approval': {
    planId: U(6),
    environmentId: U(4),
    executionPlanDigest: 'sha256:def',
    cost: { hourlyUsd: '0.012345', status: 'estimated' },
  },
  'approval.created': {
    approvalId: U(7),
    planId: U(6),
    environmentId: U(4),
    expiresAt: AT,
    costCeilingUsdPerHour: '0.50',
  },
  'approval.status_changed': { approvalId: U(7), planId: U(6), from: 'active', to: 'consumed', reason: null },
  'operation.queued': { operationId: U(5), type: 'apply', environmentId: U(4), projectId: null },
  'operation.started': { operationId: U(5), type: 'apply', attempt: 1 },
  'operation.phase_changed': { operationId: U(5), type: 'apply', phase: 'provision' },
  'operation.retry_scheduled': {
    operationId: U(5),
    type: 'prepare',
    nextAttemptAt: AT,
    failureCode: 'TF_INIT_FAILED',
  },
  'operation.succeeded': { operationId: U(5), type: 'apply' },
  'operation.failed': {
    operationId: U(5),
    type: 'apply',
    failureCode: 'TF_APPLY_FAILED',
    failureClass: 'non_retryable',
  },
  'operation.cancelled': { operationId: U(5), type: 'prepare' },
  'operation.outcome_unknown': { operationId: U(5), type: 'apply' },
};

const envelope = (type: EventType, data: unknown) => ({
  id: U(100),
  type,
  schemaVersion: 1,
  source: 'cloudforge',
  organizationId: U(200),
  sequence: 12,
  subject: { kind: 'environment', id: U(4) },
  environmentId: U(4),
  correlationId: U(300),
  causationId: null,
  occurredAt: AT,
  data,
});

describe('event catalog', () => {
  it('lists exactly the 25 documented types in catalog order', () => {
    expect(EVENT_TYPES).toHaveLength(25);
    expect([...EVENT_TYPES]).toEqual(Object.keys(SAMPLES));
    expect(Object.keys(EVENT_DATA_SCHEMAS)).toEqual([...EVENT_TYPES]);
  });

  it('does not include the webhook-only ping event', () => {
    expect(EVENT_TYPES).not.toContain('cloudforge.ping' as EventType);
  });
});

describe.each(Object.entries(SAMPLES) as [EventType, Record<string, unknown>][])('%s', (type, sample) => {
  const schema = EVENT_DATA_SCHEMAS[type];

  it('accepts its sample data and a full envelope around it', () => {
    expect(schema.safeParse(sample).success).toBe(true);
    expect(EventEnvelopeSchema.safeParse(envelope(type, sample)).success).toBe(true);
  });

  it('rejects unknown fields in data', () => {
    expect(schema.safeParse({ ...sample, extra: 'x' }).success).toBe(false);
  });

  it('rejects data when any single field is missing', () => {
    for (const key of Object.keys(sample)) {
      const rest = Object.fromEntries(Object.entries(sample).filter(([k]) => k !== key));
      expect(schema.safeParse(rest).success, `missing ${key}`).toBe(false);
    }
  });
});

describe('data details', () => {
  it('rejects values outside the documented enums and formats', () => {
    const bad = (type: EventType, patch: Record<string, unknown>) =>
      EVENT_DATA_SCHEMAS[type].safeParse({ ...SAMPLES[type], ...patch }).success;
    expect(bad('environment.status_changed', { to: 'sleeping' })).toBe(false);
    expect(bad('environment.delete_requested', { reason: 'bored' })).toBe(false);
    expect(bad('plan.created', { costStatus: 'cheap' })).toBe(false);
    expect(bad('operation.failed', { failureClass: 'sad' })).toBe(false);
    expect(bad('operation.started', { attempt: 0 })).toBe(false);
    expect(bad('analysis.completed', { componentCount: -1 })).toBe(false);
    expect(bad('approval.created', { costCeilingUsdPerHour: 0.5 })).toBe(false);
    expect(bad('environment.created', { expiresAt: '2027-01-05' })).toBe(false);
    expect(bad('environment.ready', { endpoints: [{ component: 'a', url: 'x', protocol: 'https' }] })).toBe(
      false,
    );
  });
});

describe('EventEnvelopeSchema', () => {
  const base = envelope('environment.deleted', SAMPLES['environment.deleted']);

  it.each([
    ['an unknown type', { type: 'environment.exploded' }],
    ['the ping type', { type: 'cloudforge.ping' }],
    ['schemaVersion 2', { schemaVersion: 2 }],
    ['another source', { source: 'github' }],
    ['a negative sequence', { sequence: -1 }],
    ['a fractional sequence', { sequence: 1.5 }],
    ['an unsafe integer sequence', { sequence: 2 ** 53 }],
    ['a bad subject kind', { subject: { kind: 'repository2', id: U(4) } }],
    ['a non-UUID organization id', { organizationId: 'org' }],
    ['a missing data field', { data: undefined }],
    ['an extra field', { extra: 1 }],
    ['a non-UTC timestamp', { occurredAt: '2027-01-05T10:22:31.123+05:30' }],
  ])('rejects %s', (_label, patch) => {
    expect(EventEnvelopeSchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });

  it('accepts null ids for environment, correlation and causation, and sequence 0', () => {
    const value = { ...base, environmentId: null, correlationId: null, causationId: null, sequence: 0 };
    expect(EventEnvelopeSchema.safeParse(value).success).toBe(true);
  });
});
