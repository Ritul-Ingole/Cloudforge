import type {
  ApprovalStatus,
  Endpoint,
  EnvironmentStatus,
  EventType,
  FailureClass,
  OperationStatus,
  OperationType,
  PlanStatus,
} from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { enqueueOutbox, recordDomainEvent } from '@cloudforge/db';
import type { OperationRow, TxDb } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import {
  OPERATION_MAX_ATTEMPTS,
  TERMINAL_OPERATION_STATUSES,
  TERMINAL_PLAN_STATUSES,
  assertTransition,
} from '../domain/state-machines.js';
import { onOperationTerminal } from './intents.js';

/** Request and cause identifiers copied onto the events a transition emits. */
export type Trace = { correlationId?: string | null; causationId?: string | null };

/** Extra facts for the events of an environment transition. */
export type EventSpec = Trace & {
  operationId?: string | null;
  reason?: string | null;
  /** Required for `failed` (event `environment.failed`). */
  failureCode?: string;
};

/** Environment columns a transition may set. Status, mutex columns, `version` and `deletedAt` are set by the service. */
export type EnvironmentPatch = {
  lastAppliedPlanId?: string | null;
  currentCommitSha?: string | null;
  latestCommitSha?: string | null;
  endpoints?: Endpoint[];
  needsInterventionReason?: string | null;
  consecutiveHealthFailures?: number;
};

export type PlanPatch = { executionPlanId?: string | null; supersededByPlanId?: string | null };

export type OperationFailure = { code: string; class: FailureClass; message?: string | null };

/** An operation that claims the environment mutex. `analyze` has no environment and is rejected. */
export type NewOperation = Trace & {
  type: Exclude<OperationType, 'analyze'>;
  planId?: string | null;
  requestedBy: string;
  reason?: string | null;
};

export type TransitionService = {
  environment(
    tx: TxDb,
    e: {
      organizationId: string;
      environmentId: string;
      expectedVersion?: number;
      to: EnvironmentStatus;
      patch?: Partial<EnvironmentPatch>;
      event?: EventSpec;
    },
  ): Promise<void>;
  /** Releases `open_plan_id` on terminal statuses and invalidates active approvals on superseded, expired and cancelled. */
  plan(
    tx: TxDb,
    p: {
      organizationId: string;
      planId: string;
      to: PlanStatus;
      reason?: string;
      patch?: Partial<PlanPatch>;
      trace?: Trace;
    },
  ): Promise<void>;
  approval(
    tx: TxDb,
    a: {
      organizationId: string;
      approvalId: string;
      to: ApprovalStatus;
      reason?: string;
      consumedByOperationId?: string;
      trace?: Trace;
    },
  ): Promise<void>;
  /**
   * Same-status calls with a new `phase` on a `running` or `cancel_requested` operation only record the
   * phase change. Terminal transitions release `active_operation_id` and call `onOperationTerminal`.
   */
  operation(
    tx: TxDb,
    o: {
      organizationId: string;
      operationId: string;
      to: OperationStatus;
      phase?: string | null;
      failure?: OperationFailure | null;
      result?: unknown;
      /** Required for `retry_wait`. */
      nextAttemptAt?: Date;
    },
  ): Promise<void>;
  /** Inserts a queued operation and its outbox row, then takes `active_operation_id`. `ENVIRONMENT_BUSY` if held. */
  claimEnvironmentMutex(
    tx: TxDb,
    input: { organizationId: string; environmentId: string; operation: NewOperation },
  ): Promise<{ operationId: string }>;
  /** Supersedes the previous open plan (and invalidates its approvals), then takes `open_plan_id`. */
  claimOpenPlan(
    tx: TxDb,
    input: { organizationId: string; environmentId: string; planId: string },
  ): Promise<{ supersededPlanId: string | null }>;
};

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);
const versionConflict = (): AppError =>
  new AppError('VERSION_CONFLICT', 'The resource was changed by someone else.');
const busy = (): AppError =>
  new AppError('ENVIRONMENT_BUSY', 'The environment already has an active operation.');
const missing = (what: string): AppError =>
  new AppError('INTERNAL', `${what} is required for this transition`);

const PLAN_INVALIDATES_APPROVALS: readonly PlanStatus[] = ['superseded', 'expired', 'cancelled'];

/**
 * All status changes of environments, plans, approvals and operations go through this service. Each
 * method runs inside the caller's transaction and records its domain events there.
 *
 * @see docs/specs/STATE_MACHINES.md
 * @see docs/specs/EVENTS.md#4-emission-rules
 */
export function createTransitionService(deps: ServiceDeps): TransitionService {
  async function emit(
    tx: TxDb,
    organizationId: string,
    type: EventType,
    subject: { kind: string; id: string },
    environmentId: string | null,
    trace: Trace | undefined,
    data: unknown,
  ): Promise<void> {
    await recordDomainEvent(tx, {
      organizationId,
      type,
      subject,
      environmentId,
      correlationId: trace?.correlationId ?? null,
      causationId: trace?.causationId ?? null,
      data,
    });
  }

  /**
   * `cf_time_to_ready_seconds` (environment ready minus the apply operation's creation) and `cf_cleanup_lag_seconds`
   * (deletion minus the expiry for TTL deletions, minus the delete request otherwise). The `target` label is the
   * target kind. Recorded when the transition is made; a rolled-back transaction would still have counted.
   *
   * @see docs/operations/OBSERVABILITY.md#2-metrics
   */
  async function recordLifecycleMetrics(
    tx: TxDb,
    e: Parameters<TransitionService['environment']>[1],
    row: {
      targetId: string;
      expiresAt: Date | null;
      deleteRequestedAt: Date | null;
      deleteReason: string | null;
    },
  ): Promise<void> {
    if (deps.telemetry === undefined || (e.to !== 'ready' && e.to !== 'deleted')) return;
    const org = tx.forOrg(e.organizationId);
    const target = await org.targets.get(row.targetId);
    if (target === null) return;
    const now = deps.clock.now().getTime();
    if (e.to === 'ready') {
      const operationId = e.event?.operationId;
      const operation = operationId == null ? null : await org.operations.get(operationId);
      if (operation === null || operation.type !== 'apply') return;
      deps.telemetry.record(
        'cf_time_to_ready_seconds',
        Math.max(0, now - operation.createdAt.getTime()) / 1000,
        {
          target: target.kind,
        },
      );
      return;
    }
    const reason = row.deleteReason ?? 'manual';
    const since = reason === 'ttl' ? row.expiresAt : row.deleteRequestedAt;
    if (since === null) return;
    deps.telemetry.record('cf_cleanup_lag_seconds', Math.max(0, now - since.getTime()) / 1000, {
      target: target.kind,
      reason,
    });
  }

  const svc: TransitionService = {
    async environment(tx, e) {
      const envs = tx.forOrg(e.organizationId).environments;
      const row = await envs.lock(e.environmentId);
      if (row === null) throw notFound('Environment');
      if (e.expectedVersion !== undefined && row.version !== e.expectedVersion) throw versionConflict();
      assertTransition('environment', row.status, e.to);

      const patch = e.patch ?? {};
      const event = e.event;
      const reason = patch.needsInterventionReason ?? event?.reason ?? null;
      const count = await envs.updateIf(
        row.id,
        { version: row.version },
        {
          ...patch,
          status: e.to,
          ...(e.to === 'needs_intervention' && patch.needsInterventionReason === undefined
            ? { needsInterventionReason: reason }
            : {}),
          ...(e.to === 'deleted' ? { deletedAt: deps.clock.now(), nameKey: `${row.name}~${row.id}` } : {}),
        },
      );
      if (count !== 1) throw versionConflict();

      const subject = { kind: 'environment', id: row.id };
      const trace = event;
      await emit(tx, e.organizationId, 'environment.status_changed', subject, row.id, trace, {
        environmentId: row.id,
        from: row.status,
        to: e.to,
        operationId: event?.operationId ?? null,
        reason: event?.reason ?? null,
      });
      await recordLifecycleMetrics(tx, e, row);
      if (e.to === 'ready') {
        await emit(tx, e.organizationId, 'environment.ready', subject, row.id, trace, {
          environmentId: row.id,
          planId: patch.lastAppliedPlanId ?? row.lastAppliedPlanId,
          commitSha: patch.currentCommitSha ?? row.currentCommitSha,
          endpoints: patch.endpoints ?? row.endpoints,
        });
      } else if (e.to === 'failed') {
        if (event?.operationId == null || event.failureCode === undefined) {
          throw missing('event.operationId and event.failureCode');
        }
        await emit(tx, e.organizationId, 'environment.failed', subject, row.id, trace, {
          environmentId: row.id,
          operationId: event.operationId,
          failureCode: event.failureCode,
        });
      } else if (e.to === 'needs_intervention') {
        if (reason === null) throw missing('A reason');
        await emit(tx, e.organizationId, 'environment.needs_intervention', subject, row.id, trace, {
          environmentId: row.id,
          operationId: event?.operationId ?? null,
          reason,
        });
      } else if (e.to === 'deleted') {
        await emit(tx, e.organizationId, 'environment.deleted', subject, row.id, trace, {
          environmentId: row.id,
        });
      }
    },

    async plan(tx, p) {
      const org = tx.forOrg(p.organizationId);
      const peek = await org.plans.get(p.planId);
      if (peek === null) throw notFound('Plan');
      // Lock order is always environment, then plan, then approval (no deadlocks between methods).
      const env = await org.environments.lock(peek.environmentId);
      if (env === null) throw notFound('Environment');
      const row = await org.plans.lock(p.planId);
      if (row === null) throw notFound('Plan');
      assertTransition('plan', row.status, p.to);

      const count = await org.plans.updateStatus(row.id, row.status, p.to, {
        statusReason: p.reason ?? null,
        ...(p.patch?.executionPlanId === undefined ? {} : { executionPlanId: p.patch.executionPlanId }),
        ...(p.patch?.supersededByPlanId === undefined
          ? {}
          : { supersededByPlanId: p.patch.supersededByPlanId }),
      });
      if (count !== 1) throw versionConflict();

      const subject = { kind: 'plan', id: row.id };
      await emit(tx, p.organizationId, 'plan.status_changed', subject, row.environmentId, p.trace, {
        planId: row.id,
        environmentId: row.environmentId,
        from: row.status,
        to: p.to,
        reason: p.reason ?? null,
      });
      if (p.to === 'awaiting_approval') {
        const executionPlanId = p.patch?.executionPlanId ?? row.executionPlanId;
        const digest = executionPlanId === null ? null : await org.plans.executionPlanDigest(executionPlanId);
        if (digest === null) throw missing('An execution plan');
        await emit(tx, p.organizationId, 'plan.awaiting_approval', subject, row.environmentId, p.trace, {
          planId: row.id,
          environmentId: row.environmentId,
          executionPlanDigest: digest,
          cost: {
            hourlyUsd: row.costHourlyUsd === null ? null : row.costHourlyUsd.toFixed(6),
            status: row.costStatus,
          },
        });
      }
      if (TERMINAL_PLAN_STATUSES.includes(p.to)) {
        await org.environments.updateIf(env.id, { openPlanId: row.id }, { openPlanId: null });
      }
      if (PLAN_INVALIDATES_APPROVALS.includes(p.to)) {
        for (const approval of await org.approvals.listActiveByPlan(row.id)) {
          await svc.approval(tx, {
            organizationId: p.organizationId,
            approvalId: approval.id,
            to: 'invalidated',
            reason: `plan_${p.to}`,
            ...(p.trace === undefined ? {} : { trace: p.trace }),
          });
        }
      }
    },

    async approval(tx, a) {
      const org = tx.forOrg(a.organizationId);
      const row = await org.approvals.lock(a.approvalId);
      if (row === null) throw notFound('Approval');
      assertTransition('approval', row.status, a.to);
      if (a.to === 'consumed' && a.consumedByOperationId === undefined) {
        throw missing('consumedByOperationId');
      }
      const now = deps.clock.now();
      const count = await org.approvals.updateStatus(row.id, row.status, a.to, {
        ...(a.to === 'consumed'
          ? { consumedAt: now, consumedByOperationId: a.consumedByOperationId ?? null }
          : {}),
        ...(a.to === 'revoked' ? { revokedAt: now } : {}),
        ...(a.to === 'invalidated' ? { invalidatedReason: a.reason ?? null } : {}),
      });
      if (count !== 1) throw versionConflict();
      const plan = await org.plans.get(row.planId);
      await emit(
        tx,
        a.organizationId,
        'approval.status_changed',
        { kind: 'approval', id: row.id },
        plan?.environmentId ?? null,
        a.trace,
        { approvalId: row.id, planId: row.planId, from: row.status, to: a.to, reason: a.reason ?? null },
      );
    },

    async operation(tx, o) {
      const org = tx.forOrg(o.organizationId);
      const peek = await org.operations.get(o.operationId);
      if (peek === null) throw notFound('Operation');
      if (peek.environmentId !== null) await org.environments.lock(peek.environmentId);
      const row = await org.operations.lock(o.operationId);
      if (row === null) throw notFound('Operation');

      const phaseOnly =
        o.to === row.status &&
        o.phase !== undefined &&
        (row.status === 'running' || row.status === 'cancel_requested');
      const phaseChanged = o.phase != null && o.phase !== row.phase;
      const subject = { kind: 'operation', id: row.id };
      const trace: Trace = { correlationId: row.correlationId };
      const base = { operationId: row.id, type: row.type };

      if (phaseOnly) {
        if (!phaseChanged) return;
        const count = await org.operations.updateStatus(row.id, row.status, row.status, {
          phase: o.phase ?? null,
        });
        if (count !== 1) throw versionConflict();
        await emit(tx, o.organizationId, 'operation.phase_changed', subject, row.environmentId, trace, {
          ...base,
          phase: o.phase,
        });
        return;
      }

      assertTransition('operation', row.status, o.to);
      if (o.to === 'retry_wait' && (o.nextAttemptAt === undefined || !o.failure)) {
        throw missing('nextAttemptAt and failure');
      }
      if (o.to === 'failed' && !o.failure) throw missing('failure');
      const now = deps.clock.now();
      const terminal = TERMINAL_OPERATION_STATUSES.includes(o.to);
      const count = await org.operations.updateStatus(row.id, row.status, o.to, {
        ...(o.phase === undefined ? {} : { phase: o.phase }),
        ...(o.failure === undefined
          ? {}
          : {
              failureCode: o.failure?.code ?? null,
              failureClass: o.failure?.class ?? null,
              failureMessage: o.failure?.message ?? null,
            }),
        ...(o.result === undefined ? {} : { result: o.result }),
        ...(o.nextAttemptAt === undefined ? {} : { nextAttemptAt: o.nextAttemptAt }),
        ...(o.to === 'running' && row.startedAt === null ? { startedAt: now } : {}),
        ...(o.to === 'cancel_requested' ? { cancelRequestedAt: now } : {}),
        ...(terminal ? { finishedAt: now } : {}),
      });
      if (count !== 1) throw versionConflict();

      const emitOp = (type: EventType, data: Record<string, unknown>): Promise<void> =>
        emit(tx, o.organizationId, type, subject, row.environmentId, trace, { ...base, ...data });
      switch (o.to) {
        case 'queued':
          await emitOp('operation.queued', { environmentId: row.environmentId, projectId: row.projectId });
          break;
        case 'running':
          await emitOp('operation.started', { attempt: Math.max(1, row.attemptCount) });
          break;
        case 'retry_wait':
          await emitOp('operation.retry_scheduled', {
            nextAttemptAt: o.nextAttemptAt?.toISOString(),
            failureCode: o.failure?.code,
          });
          break;
        case 'succeeded':
          await emitOp('operation.succeeded', {});
          break;
        case 'failed':
          await emitOp('operation.failed', { failureCode: o.failure?.code, failureClass: o.failure?.class });
          break;
        case 'cancelled':
          await emitOp('operation.cancelled', {});
          break;
        case 'outcome_unknown':
          await emitOp('operation.outcome_unknown', {});
          break;
        default:
          break; // cancel_requested has no event in the catalog
      }
      if (phaseChanged) await emitOp('operation.phase_changed', { phase: o.phase });

      if (terminal) {
        if (row.environmentId !== null) {
          await org.environments.updateIf(
            row.environmentId,
            { activeOperationId: row.id },
            { activeOperationId: null },
          );
        }
        const updated: OperationRow | null = await org.operations.get(row.id);
        if (updated === null) throw notFound('Operation');
        await onOperationTerminal(tx, svc, updated);
      }
    },

    async claimEnvironmentMutex(tx, input) {
      const op = input.operation;
      // Runtime guard: callers outside the type system must not claim the mutex for analyze.
      if ((op.type as OperationType) === 'analyze') {
        throw new AppError('INTERNAL', 'analyze operations do not take the environment mutex');
      }
      const org = tx.forOrg(input.organizationId);
      const env = await org.environments.lock(input.environmentId);
      if (env === null) throw notFound('Environment');
      if (env.activeOperationId !== null) throw busy(); // nothing has been written yet

      const operationId = deps.ids.newId();
      const correlationId = op.correlationId ?? operationId;
      await org.operations.insertQueued({
        id: operationId,
        type: op.type,
        environmentId: env.id,
        projectId: env.projectId,
        planId: op.planId ?? null,
        requestedBy: op.requestedBy,
        reason: op.reason ?? null,
        maxAttempts: OPERATION_MAX_ATTEMPTS[op.type],
        correlationId,
      });
      await enqueueOutbox(tx, {
        organizationId: input.organizationId,
        operationId,
        correlationId,
        traceparent: deps.telemetry?.traceparent() ?? null,
      });
      await emit(
        tx,
        input.organizationId,
        'operation.queued',
        { kind: 'operation', id: operationId },
        env.id,
        { correlationId, causationId: op.causationId ?? null },
        { operationId, type: op.type, environmentId: env.id, projectId: env.projectId },
      );
      const count = await org.environments.updateIf(
        env.id,
        { activeOperationId: null },
        { activeOperationId: operationId },
      );
      if (count !== 1) throw busy();
      return { operationId };
    },

    async claimOpenPlan(tx, input) {
      const org = tx.forOrg(input.organizationId);
      const env = await org.environments.lock(input.environmentId);
      if (env === null) throw notFound('Environment');
      let supersededPlanId: string | null = null;
      if (env.openPlanId !== null && env.openPlanId !== input.planId) {
        const previous = await org.plans.get(env.openPlanId);
        if (previous?.status === 'applying') throw busy();
        if (previous !== null) {
          await svc.plan(tx, {
            organizationId: input.organizationId,
            planId: previous.id,
            to: 'superseded',
            reason: 'superseded_by_new_plan',
            patch: { supersededByPlanId: input.planId },
          });
          supersededPlanId = previous.id;
        }
      }
      if (env.openPlanId !== input.planId) {
        // svc.plan released the old holder; take the column only while it is free.
        const count = await org.environments.updateIf(
          env.id,
          { openPlanId: null },
          { openPlanId: input.planId },
        );
        if (count !== 1) throw busy();
      }
      return { supersededPlanId };
    },
  };
  return svc;
}
