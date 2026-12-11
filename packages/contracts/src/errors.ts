import { z } from 'zod';

/**
 * HTTP error codes: status and whether a client may retry. Codes are stable forever.
 * Generated from the table in docs/specs/ERRORS.md section 2 (`yes ...` in "Client may retry" means true).
 *
 * @see docs/specs/ERRORS.md#2-http-error-codes
 */
export const ERROR_CODES = {
  VALIDATION_FAILED: { status: 400, retryable: false },
  MALFORMED_JSON: { status: 400, retryable: false },
  UNAUTHENTICATED: { status: 401, retryable: false },
  SESSION_EXPIRED: { status: 401, retryable: false },
  API_KEY_REVOKED: { status: 401, retryable: false },
  WEBHOOK_SIGNATURE_INVALID: { status: 401, retryable: false },
  CSRF_INVALID: { status: 403, retryable: false },
  ORIGIN_FORBIDDEN: { status: 403, retryable: false },
  FORBIDDEN: { status: 403, retryable: false },
  SCOPE_INSUFFICIENT: { status: 403, retryable: false },
  SELF_APPROVAL_FORBIDDEN: { status: 403, retryable: false },
  AI_DISABLED: { status: 403, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  METHOD_NOT_ALLOWED: { status: 405, retryable: false },
  CONFLICT: { status: 409, retryable: false },
  VERSION_CONFLICT: { status: 409, retryable: true },
  IDEMPOTENCY_IN_PROGRESS: { status: 409, retryable: true },
  ENVIRONMENT_BUSY: { status: 409, retryable: true },
  ENVIRONMENT_STATE_INVALID: { status: 409, retryable: false },
  PLAN_NOT_READY: { status: 409, retryable: false },
  PLAN_SUPERSEDED: { status: 409, retryable: false },
  EXECUTION_PLAN_MISMATCH: { status: 409, retryable: false },
  APPROVAL_EXPIRED: { status: 409, retryable: false },
  APPROVAL_INVALIDATED: { status: 409, retryable: false },
  OPERATION_NOT_CANCELLABLE: { status: 409, retryable: false },
  OPERATION_NOT_RETRYABLE: { status: 409, retryable: false },
  LAST_OWNER: { status: 409, retryable: false },
  REPO_CONNECTION_EXISTS: { status: 409, retryable: false },
  INVITATION_EXPIRED: { status: 410, retryable: false },
  PAYLOAD_TOO_LARGE: { status: 413, retryable: false },
  AI_INPUT_TOO_LARGE: { status: 413, retryable: false },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, retryable: false },
  IDEMPOTENCY_KEY_REUSED: { status: 422, retryable: false },
  SPEC_INVALID: { status: 422, retryable: false },
  SPEC_VERSION_UNSUPPORTED: { status: 422, retryable: false },
  COMPILE_FAILED: { status: 422, retryable: false },
  PLAN_INFEASIBLE: { status: 422, retryable: false },
  POLICY_DENIED: { status: 422, retryable: false },
  COST_UNKNOWN: { status: 422, retryable: false },
  QUOTA_EXCEEDED: { status: 422, retryable: false },
  TTL_EXTENSION_EXCEEDS_LIMIT: { status: 422, retryable: false },
  TARGET_NOT_ENABLED: { status: 422, retryable: false },
  TRUSTED_REPOSITORY_REQUIRED: { status: 422, retryable: false },
  REPO_TOO_LARGE: { status: 422, retryable: false },
  WEBHOOK_URL_FORBIDDEN: { status: 422, retryable: false },
  INVITATION_INVALID: { status: 422, retryable: false },
  RATE_LIMITED: { status: 429, retryable: true },
  AI_BUDGET_EXCEEDED: { status: 429, retryable: true },
  INTERNAL: { status: 500, retryable: true },
  GITHUB_UNAVAILABLE: { status: 502, retryable: true },
  AI_OUTPUT_INVALID: { status: 502, retryable: true },
  SERVICE_UNAVAILABLE: { status: 503, retryable: true },
  GITHUB_NOT_CONFIGURED: { status: 503, retryable: false },
  GITHUB_RATE_LIMITED: { status: 503, retryable: true },
  AI_PROVIDER_UNAVAILABLE: { status: 503, retryable: true },
  TARGET_UNAVAILABLE: { status: 503, retryable: true },
} as const satisfies Record<string, { status: number; retryable: boolean }>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** Every error code as a list, for schemas that need an enum. */
export const ERROR_CODE_LIST = Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]];

export type FailureClassOrNull = 'retryable' | 'non_retryable' | 'uncertain' | null;

/**
 * Operation failure codes stored in `operations.failure_code` and their retry class. `maxAttempts` is
 * the number written in ERRORS.md section 3 ("max N"); CF-046 decides how it is counted.
 * `LEASE_LOST` and `CANCELLED` have no class (attempt outcome and terminal state).
 *
 * @see docs/specs/ERRORS.md#3-operation-failure-codes
 */
export const FAILURE_CODES = {
  SOURCE_FETCH_FAILED: { class: 'retryable' },
  REPO_TOO_LARGE: { class: 'non_retryable' },
  TRUSTED_REPOSITORY_REQUIRED: { class: 'non_retryable' },
  BUILD_FAILED: { class: 'non_retryable' },
  BUILD_TIMEOUT: { class: 'retryable', maxAttempts: 1 },
  BUILD_INFRA_ERROR: { class: 'retryable' },
  TF_INIT_FAILED: { class: 'retryable' },
  TF_PLAN_FAILED: { class: 'non_retryable' },
  TF_LOCK_HELD: { class: 'retryable' },
  TF_PLAN_STALE: { class: 'non_retryable' },
  TF_APPLY_FAILED: { class: 'non_retryable' },
  TF_DESTROY_FAILED: { class: 'retryable', maxAttempts: 3 },
  TF_TIMEOUT: { class: 'uncertain' },
  TF_OUTCOME_UNKNOWN: { class: 'uncertain' },
  TF_STATE_MISMATCH: { class: 'uncertain' },
  PLAN_NONCONFORMING: { class: 'non_retryable' },
  POLICY_DENIED_EXECUTION: { class: 'non_retryable' },
  APPROVAL_INVALID_AT_EXECUTION: { class: 'non_retryable' },
  HEALTH_CHECK_FAILED: { class: 'non_retryable' },
  HEALTH_CHECK_TIMEOUT: { class: 'non_retryable' },
  DESTROY_OWNERSHIP_VIOLATION: { class: 'non_retryable' },
  PROVIDER_THROTTLED: { class: 'retryable' },
  PROVIDER_AUTH_FAILED: { class: 'non_retryable' },
  TARGET_GUARD_BLOCKED: { class: 'non_retryable' },
  TARGET_UNAVAILABLE: { class: 'retryable' },
  LEASE_LOST: { class: null },
  CANCELLED: { class: null },
  INTERNAL_WORKER_ERROR: { class: 'retryable', maxAttempts: 2 },
} as const satisfies Record<string, { class: FailureClassOrNull; maxAttempts?: number }>;

export type FailureCode = keyof typeof FAILURE_CODES;

const ErrorDetailSchema = z.strictObject({
  path: z.string().optional(),
  code: z.string().min(1),
  message: z.string(),
  meta: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});

/**
 * Body of every non-2xx API response.
 *
 * @see docs/specs/ERRORS.md#1-error-envelope
 */
export const ErrorEnvelopeSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum(ERROR_CODE_LIST),
    message: z.string(),
    requestId: z.uuid(),
    details: z.array(ErrorDetailSchema).optional(),
  }),
});

export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
