// Enum values are lowercase snake_case (planning profiles use kebab-case) exactly as in
// docs/specs/STATE_MACHINES.md and docs/specs/DATA_MODEL.md.

export const ROLES = ['owner', 'admin', 'developer', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const TARGET_KINDS = ['simulated', 'local_docker', 'aws'] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const ENVIRONMENT_STATUSES = [
  'pending',
  'provisioning',
  'ready',
  'updating',
  'degraded',
  'failed',
  'deleting',
  'deleted',
  'needs_intervention',
] as const;
export type EnvironmentStatus = (typeof ENVIRONMENT_STATUSES)[number];

export const PLAN_STATUSES = [
  'rejected',
  'compiled',
  'preparing',
  'awaiting_approval',
  'approved',
  'applying',
  'applied',
  'failed',
  'superseded',
  'expired',
  'cancelled',
] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** Plan statuses that hold `environments.open_plan_id`. */
export const NON_TERMINAL_PLAN_STATUSES = [
  'compiled',
  'preparing',
  'awaiting_approval',
  'approved',
  'applying',
] as const satisfies readonly PlanStatus[];

export const APPROVAL_STATUSES = ['active', 'consumed', 'expired', 'revoked', 'invalidated'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const OPERATION_TYPES = ['analyze', 'prepare', 'apply', 'destroy', 'reconcile'] as const;
export type OperationType = (typeof OPERATION_TYPES)[number];

export const OPERATION_STATUSES = [
  'queued',
  'running',
  'retry_wait',
  'cancel_requested',
  'succeeded',
  'failed',
  'cancelled',
  'outcome_unknown',
] as const;
export type OperationStatus = (typeof OPERATION_STATUSES)[number];

export const TERMINAL_OPERATION_STATUSES = [
  'succeeded',
  'failed',
  'cancelled',
  'outcome_unknown',
] as const satisfies readonly OperationStatus[];

export const FAILURE_CLASSES = ['retryable', 'non_retryable', 'uncertain'] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

export const ANALYSIS_STATUSES = ['queued', 'running', 'succeeded', 'unsupported', 'failed'] as const;
export type AnalysisStatus = (typeof ANALYSIS_STATUSES)[number];

export const API_KEY_SCOPES = [
  'read',
  'environments:write',
  'plans:approve-local',
  'webhooks:manage',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

// `weighted` is added by CF-099 in its own migration.
export const PLANNING_PROFILES = ['minimal-cost', 'balanced'] as const;
export type PlanningProfile = (typeof PLANNING_PROFILES)[number];

export const COST_STATUSES = ['exact', 'estimated', 'provisional', 'partial', 'unknown'] as const;
export type CostStatus = (typeof COST_STATUSES)[number];

export const DELETE_REASONS = ['manual', 'ttl', 'pr_closed', 'api', 'admin_force'] as const;
export type DeleteReason = (typeof DELETE_REASONS)[number];

/**
 * Phases of each operation type, in order.
 *
 * @see docs/specs/STATE_MACHINES.md#41-phases
 */
export const OPERATION_PHASES: Readonly<Record<OperationType, readonly string[]>> = {
  analyze: ['fetch_source', 'detect', 'store'],
  prepare: ['fetch_source', 'build', 'generate', 'plan', 'check', 'store'],
  apply: ['verify_approval', 'provision', 'verify_health', 'finalize'],
  destroy: ['plan_destroy', 'ownership_check', 'destroy', 'verify_absent', 'finalize'],
  reconcile: ['observe', 'compare', 'verify_health', 'finalize'],
};

/** Phases where losing the lease means the outcome is unknown. */
export const UNSAFE_PHASES: Readonly<Record<OperationType, readonly string[]>> = {
  analyze: [],
  prepare: [],
  apply: ['provision'],
  destroy: ['destroy'],
  reconcile: [],
};
