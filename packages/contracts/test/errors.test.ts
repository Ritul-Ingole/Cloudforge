import { describe, expect, it } from 'vitest';
import { ERROR_CODES, ErrorEnvelopeSchema, FAILURE_CODES } from '../src/errors.js';

// Copied from docs/specs/ERRORS.md sections 2 and 3. If the doc changes, change this table and the code together.
const DOCUMENTED_HTTP_ERRORS: readonly (readonly [string, number, boolean])[] = [
  ['VALIDATION_FAILED', 400, false],
  ['MALFORMED_JSON', 400, false],
  ['UNAUTHENTICATED', 401, false],
  ['SESSION_EXPIRED', 401, false],
  ['API_KEY_REVOKED', 401, false],
  ['WEBHOOK_SIGNATURE_INVALID', 401, false],
  ['CSRF_INVALID', 403, false],
  ['ORIGIN_FORBIDDEN', 403, false],
  ['FORBIDDEN', 403, false],
  ['SCOPE_INSUFFICIENT', 403, false],
  ['SELF_APPROVAL_FORBIDDEN', 403, false],
  ['AI_DISABLED', 403, false],
  ['NOT_FOUND', 404, false],
  ['METHOD_NOT_ALLOWED', 405, false],
  ['CONFLICT', 409, false],
  ['VERSION_CONFLICT', 409, true],
  ['IDEMPOTENCY_IN_PROGRESS', 409, true],
  ['ENVIRONMENT_BUSY', 409, true],
  ['ENVIRONMENT_STATE_INVALID', 409, false],
  ['PLAN_NOT_READY', 409, false],
  ['PLAN_SUPERSEDED', 409, false],
  ['EXECUTION_PLAN_MISMATCH', 409, false],
  ['APPROVAL_EXPIRED', 409, false],
  ['APPROVAL_INVALIDATED', 409, false],
  ['OPERATION_NOT_CANCELLABLE', 409, false],
  ['OPERATION_NOT_RETRYABLE', 409, false],
  ['LAST_OWNER', 409, false],
  ['REPO_CONNECTION_EXISTS', 409, false],
  ['INVITATION_EXPIRED', 410, false],
  ['PAYLOAD_TOO_LARGE', 413, false],
  ['AI_INPUT_TOO_LARGE', 413, false],
  ['UNSUPPORTED_MEDIA_TYPE', 415, false],
  ['IDEMPOTENCY_KEY_REUSED', 422, false],
  ['SPEC_INVALID', 422, false],
  ['SPEC_VERSION_UNSUPPORTED', 422, false],
  ['COMPILE_FAILED', 422, false],
  ['PLAN_INFEASIBLE', 422, false],
  ['POLICY_DENIED', 422, false],
  ['COST_UNKNOWN', 422, false],
  ['QUOTA_EXCEEDED', 422, false],
  ['TTL_EXTENSION_EXCEEDS_LIMIT', 422, false],
  ['TARGET_NOT_ENABLED', 422, false],
  ['TRUSTED_REPOSITORY_REQUIRED', 422, false],
  ['REPO_TOO_LARGE', 422, false],
  ['WEBHOOK_URL_FORBIDDEN', 422, false],
  ['INVITATION_INVALID', 422, false],
  ['RATE_LIMITED', 429, true],
  ['AI_BUDGET_EXCEEDED', 429, true],
  ['INTERNAL', 500, true],
  ['GITHUB_UNAVAILABLE', 502, true],
  ['AI_OUTPUT_INVALID', 502, true],
  ['SERVICE_UNAVAILABLE', 503, true],
  ['GITHUB_NOT_CONFIGURED', 503, false],
  ['GITHUB_RATE_LIMITED', 503, true],
  ['AI_PROVIDER_UNAVAILABLE', 503, true],
  ['TARGET_UNAVAILABLE', 503, true],
];

const DOCUMENTED_FAILURE_CODES: readonly (readonly [string, string | null, number | null])[] = [
  ['SOURCE_FETCH_FAILED', 'retryable', null],
  ['REPO_TOO_LARGE', 'non_retryable', null],
  ['TRUSTED_REPOSITORY_REQUIRED', 'non_retryable', null],
  ['BUILD_FAILED', 'non_retryable', null],
  ['BUILD_TIMEOUT', 'retryable', 1],
  ['BUILD_INFRA_ERROR', 'retryable', null],
  ['TF_INIT_FAILED', 'retryable', null],
  ['TF_PLAN_FAILED', 'non_retryable', null],
  ['TF_LOCK_HELD', 'retryable', null],
  ['TF_PLAN_STALE', 'non_retryable', null],
  ['TF_APPLY_FAILED', 'non_retryable', null],
  ['TF_DESTROY_FAILED', 'retryable', 3],
  ['TF_TIMEOUT', 'uncertain', null],
  ['TF_OUTCOME_UNKNOWN', 'uncertain', null],
  ['TF_STATE_MISMATCH', 'uncertain', null],
  ['PLAN_NONCONFORMING', 'non_retryable', null],
  ['POLICY_DENIED_EXECUTION', 'non_retryable', null],
  ['APPROVAL_INVALID_AT_EXECUTION', 'non_retryable', null],
  ['HEALTH_CHECK_FAILED', 'non_retryable', null],
  ['HEALTH_CHECK_TIMEOUT', 'non_retryable', null],
  ['DESTROY_OWNERSHIP_VIOLATION', 'non_retryable', null],
  ['PROVIDER_THROTTLED', 'retryable', null],
  ['PROVIDER_AUTH_FAILED', 'non_retryable', null],
  ['TARGET_GUARD_BLOCKED', 'non_retryable', null],
  ['TARGET_UNAVAILABLE', 'retryable', null],
  ['LEASE_LOST', null, null],
  ['CANCELLED', null, null],
  ['INTERNAL_WORKER_ERROR', 'retryable', 2],
];

const REQUEST_ID = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';

describe('ERROR_CODES', () => {
  it('matches every documented HTTP error code, status and retry flag', () => {
    const actual = Object.entries(ERROR_CODES).map(([code, v]) => [code, v.status, v.retryable]);
    expect(actual).toEqual(DOCUMENTED_HTTP_ERRORS.map((row) => [...row]));
  });

  it('uses UPPER_SNAKE_CASE codes and valid HTTP error statuses', () => {
    for (const [code, { status }] of Object.entries(ERROR_CODES)) {
      expect(code).toMatch(/^[A-Z][A-Z_]+$/);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
  });

  it('spot-checks codes the rest of the system depends on', () => {
    expect(ERROR_CODES.NOT_FOUND).toEqual({ status: 404, retryable: false });
    expect(ERROR_CODES.VERSION_CONFLICT).toEqual({ status: 409, retryable: true });
    expect(ERROR_CODES.IDEMPOTENCY_KEY_REUSED.status).toBe(422);
    expect(ERROR_CODES.RATE_LIMITED).toEqual({ status: 429, retryable: true });
    expect(ERROR_CODES.INTERNAL).toEqual({ status: 500, retryable: true });
  });
});

describe('FAILURE_CODES', () => {
  it('matches every documented failure code, class and attempt limit', () => {
    const actual = Object.entries(FAILURE_CODES).map(([code, v]) => [
      code,
      v.class,
      'maxAttempts' in v ? v.maxAttempts : null,
    ]);
    expect(actual).toEqual(DOCUMENTED_FAILURE_CODES.map((row) => [...row]));
  });

  it('keeps the limits written in the doc', () => {
    expect(FAILURE_CODES.BUILD_TIMEOUT).toEqual({ class: 'retryable', maxAttempts: 1 });
    expect(FAILURE_CODES.TF_DESTROY_FAILED).toEqual({ class: 'retryable', maxAttempts: 3 });
    expect(FAILURE_CODES.INTERNAL_WORKER_ERROR).toEqual({ class: 'retryable', maxAttempts: 2 });
    expect(FAILURE_CODES.LEASE_LOST.class).toBeNull();
    expect(FAILURE_CODES.CANCELLED.class).toBeNull();
    expect(FAILURE_CODES.TF_TIMEOUT.class).toBe('uncertain');
  });
});

describe('ErrorEnvelopeSchema', () => {
  const valid = {
    error: {
      code: 'SPEC_INVALID',
      message: 'The environment spec is invalid.',
      requestId: REQUEST_ID,
      details: [
        {
          path: '/spec/components/1/port',
          code: 'spec.port_out_of_range',
          message: 'Port must be between 1024 and 65535.',
          meta: { min: 1024, max: 65535, ok: false, note: null },
        },
      ],
    },
  };

  it('accepts the documented example, with or without details', () => {
    expect(ErrorEnvelopeSchema.safeParse(valid).success).toBe(true);
    expect(
      ErrorEnvelopeSchema.safeParse({ error: { code: 'INTERNAL', message: 'x', requestId: REQUEST_ID } })
        .success,
    ).toBe(true);
  });

  it.each([
    ['an unknown code', { error: { ...valid.error, code: 'NOPE' } }],
    ['a non-UUID request id', { error: { ...valid.error, requestId: 'abc' } }],
    ['an extra field', { error: { ...valid.error, stack: 'trace' } }],
    ['an extra top-level field', { ...valid, extra: 1 }],
    ['a detail without a code', { error: { ...valid.error, details: [{ message: 'm' }] } }],
    [
      'nested meta values',
      { error: { ...valid.error, details: [{ code: 'c', message: 'm', meta: { a: { b: 1 } } }] } },
    ],
  ])('rejects %s', (_label, input) => {
    expect(ErrorEnvelopeSchema.safeParse(input).success).toBe(false);
  });
});
