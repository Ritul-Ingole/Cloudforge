import { AppError } from '@cloudforge/core';
import type {
  ApprovalStatus,
  EnvironmentStatus,
  OperationStatus,
  OperationType,
  PlanStatus,
} from '@cloudforge/contracts';

type Transition<S extends string> = { from: S | null; to: S };

function table<S extends string>(edges: Readonly<Record<string, readonly S[]>>): readonly Transition<S>[] {
  const out: Transition<S>[] = [];
  for (const [from, targets] of Object.entries(edges)) {
    for (const to of targets) out.push({ from: from === 'start' ? null : (from as S), to });
  }
  return out;
}

/**
 * Allowed environment transitions (`from: null` is creation).
 *
 * @see docs/specs/STATE_MACHINES.md#1-environment
 */
export const ENVIRONMENT_TRANSITIONS: readonly Transition<EnvironmentStatus>[] = table<EnvironmentStatus>({
  start: ['pending'],
  pending: ['provisioning', 'deleted', 'deleting'],
  provisioning: ['ready', 'failed', 'needs_intervention'],
  ready: ['updating', 'degraded', 'deleting'],
  degraded: ['updating', 'ready', 'deleting'],
  failed: ['provisioning', 'updating', 'deleting'],
  updating: ['ready', 'failed', 'needs_intervention'],
  needs_intervention: ['deleting', 'ready', 'failed'],
  deleting: ['deleted', 'needs_intervention'],
});

/**
 * Allowed plan transitions.
 *
 * @see docs/specs/STATE_MACHINES.md#2-plan
 */
export const PLAN_TRANSITIONS: readonly Transition<PlanStatus>[] = table<PlanStatus>({
  start: ['rejected', 'compiled'],
  compiled: ['preparing', 'superseded', 'cancelled'],
  preparing: ['awaiting_approval', 'failed', 'cancelled', 'superseded'],
  awaiting_approval: ['approved', 'superseded', 'expired', 'cancelled'],
  approved: ['awaiting_approval', 'applying', 'superseded', 'expired'],
  applying: ['applied', 'failed'],
});

/**
 * Allowed approval transitions.
 *
 * @see docs/specs/STATE_MACHINES.md#3-approval
 */
export const APPROVAL_TRANSITIONS: readonly Transition<ApprovalStatus>[] = table<ApprovalStatus>({
  start: ['active'],
  active: ['consumed', 'expired', 'revoked', 'invalidated'],
});

/**
 * Allowed operation transitions.
 *
 * @see docs/specs/STATE_MACHINES.md#4-operation
 */
export const OPERATION_TRANSITIONS: readonly Transition<OperationStatus>[] = table<OperationStatus>({
  start: ['queued'],
  queued: ['running', 'cancelled'],
  running: ['succeeded', 'failed', 'retry_wait', 'outcome_unknown', 'cancel_requested', 'queued'],
  cancel_requested: ['cancelled', 'succeeded', 'failed', 'outcome_unknown'],
  retry_wait: ['queued', 'cancelled'],
});

/** Statuses with no outgoing transition. */
export const TERMINAL_ENVIRONMENT_STATUSES: readonly EnvironmentStatus[] = ['deleted'];
export const TERMINAL_PLAN_STATUSES: readonly PlanStatus[] = [
  'rejected',
  'applied',
  'failed',
  'superseded',
  'expired',
  'cancelled',
];
export const TERMINAL_APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  'consumed',
  'expired',
  'revoked',
  'invalidated',
];
export const TERMINAL_OPERATION_STATUSES: readonly OperationStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
  'outcome_unknown',
];

/**
 * `max_attempts` of a new operation, by type. Apply is 3 because retryable failures before the
 * `provision` phase may retry up to 3 times; retries after `provision` starts are prevented by the
 * unsafe-phase rule, not by this number.
 *
 * @see docs/specs/STATE_MACHINES.md#41-phases
 */
export const OPERATION_MAX_ATTEMPTS: Readonly<Record<OperationType, number>> = {
  analyze: 3,
  apply: 3,
  destroy: 4,
  prepare: 3,
  reconcile: 3,
};

const TABLES = {
  environment: ENVIRONMENT_TRANSITIONS,
  plan: PLAN_TRANSITIONS,
  approval: APPROVAL_TRANSITIONS,
  operation: OPERATION_TRANSITIONS,
} as const;

/**
 * Throws `INTERNAL` when `from -> to` is not in the table of `kind`. `from` is null for creation.
 *
 * @see docs/specs/STATE_MACHINES.md
 */
export function assertTransition(
  kind: 'environment' | 'plan' | 'approval' | 'operation',
  from: string | null,
  to: string,
): void {
  const allowed = (TABLES[kind] as readonly Transition<string>[]).some((t) => t.from === from && t.to === to);
  if (allowed) return;
  throw new AppError('INTERNAL', `Transition ${String(from)} -> ${to} is not allowed for ${kind}`, {
    details: [
      {
        code: 'transition_not_allowed',
        message: 'Undefined state transition',
        meta: { kind, from, to },
      },
    ],
  });
}
