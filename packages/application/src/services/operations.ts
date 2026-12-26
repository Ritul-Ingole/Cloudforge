import type { OperationStatus, OperationType, PrincipalRef } from '@cloudforge/contracts';
import { AppError, newId } from '@cloudforge/core';
import { appendAudit, enqueueOutbox, recordDomainEvent } from '@cloudforge/db';
import type { OperationFilter, OperationLogLineRow, OperationRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { OPERATION_MAX_ATTEMPTS } from '../domain/state-machines.js';
import { actorOf, auditActor } from './audit-actor.js';
import { principalRef } from './environments.js';
import type { OperationView } from './plans.js';
import { createTransitionService } from './transitions.js';

export type OperationService = {
  /** Newest first. */
  list(
    orgId: string,
    subject: AuthzSubject,
    filter: OperationFilter,
    after: { k: string; id: string } | null,
    take: number,
  ): Promise<OperationView[]>;
  get(orgId: string, subject: AuthzSubject, operationId: string): Promise<OperationView>;
  /**
   * Log lines with `seq > afterSeq`, oldest first, at most `limit`. `nextAfterSeq` is the `seq` of the last
   * line when the page is full, else null. An operation of another organization is `NOT_FOUND`.
   */
  logs(
    orgId: string,
    subject: AuthzSubject,
    operationId: string,
    query: { afterSeq: number; limit: number; attempt?: number | undefined },
  ): Promise<{ items: OperationLogLineRow[]; nextAfterSeq: number | null }>;
  /**
   * `queued` and `retry_wait` become `cancelled` at once; `running` becomes `cancel_requested`; one
   * already in `cancel_requested` is returned unchanged. A destroy and a finished operation give
   * `OPERATION_NOT_CANCELLABLE`.
   */
  cancel(
    orgId: string,
    subject: AuthzSubject,
    operationId: string,
    opts?: { requestId?: string | null },
  ): Promise<OperationView>;
  /** Only `analyze`, `destroy` and `reconcile` that failed with a retryable class. Creates a new operation. */
  retry(
    orgId: string,
    subject: AuthzSubject,
    operationId: string,
    opts?: { requestId?: string | null },
  ): Promise<OperationView>;
};

const RETRYABLE_TYPES: readonly OperationType[] = ['analyze', 'destroy', 'reconcile'];
const FINISHED: readonly OperationStatus[] = ['succeeded', 'failed', 'cancelled', 'outcome_unknown'];

const notFound = (): AppError => new AppError('NOT_FOUND', 'Operation not found.');
const notCancellable = (): AppError =>
  new AppError('OPERATION_NOT_CANCELLABLE', 'The operation cannot be cancelled.');
const notRetryable = (): AppError =>
  new AppError('OPERATION_NOT_RETRYABLE', 'The operation cannot be retried.');

/**
 * Operations API rules of API section 10 and STATE_MACHINES section 4.
 *
 * STATE_MACHINES section 5: cancelling a waiting `analyze` fails its analysis with `CANCELLED` through
 * `onOperationTerminal` (the only writer); retrying one sets the analysis back to `queued` with the error
 * code and completion time cleared. A waiting `prepare` moves its plan from `preparing` to `cancelled` in
 * the same transaction.
 *
 * @see docs/specs/API.md#10-operations-logs-and-streaming
 */
export function createOperationService(deps: ServiceDeps): OperationService {
  const { db } = deps;
  const svc = createTransitionService(deps);

  async function requestedByRef(orgId: string, requestedBy: string): Promise<PrincipalRef> {
    const [kind, id] = requestedBy.split(':');
    return principalRef(db, orgId, {
      userId: kind === 'user' && id !== undefined ? id : null,
      apiKeyId: kind === 'api_key' && id !== undefined ? id : null,
    });
  }

  async function view(orgId: string, row: OperationRow): Promise<OperationView> {
    return { row, requestedBy: await requestedByRef(orgId, row.requestedBy) };
  }

  async function getView(orgId: string, operationId: string): Promise<OperationView> {
    const row = await db.forOrg(orgId).operations.get(operationId);
    if (row === null) throw notFound();
    return view(orgId, row);
  }

  function requester(subject: AuthzSubject): {
    actor: NonNullable<ReturnType<typeof actorOf>>;
    requestedBy: string;
  } {
    const actor = actorOf(subject.principal);
    if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const requestedBy =
      actor.kind === 'user'
        ? `user:${actor.userId}`
        : actor.kind === 'api_key'
          ? `api_key:${actor.apiKeyId}`
          : `system:${actor.name}`;
    return { actor, requestedBy };
  }

  return {
    async list(orgId, subject, filter, after, take) {
      assertCan(subject, 'operations.read');
      const rows = await db.forOrg(orgId).operations.list(filter, { after, take });
      const refs = new Map<string, PrincipalRef>();
      const views: OperationView[] = [];
      for (const row of rows) {
        let ref = refs.get(row.requestedBy);
        if (ref === undefined) {
          ref = await requestedByRef(orgId, row.requestedBy);
          refs.set(row.requestedBy, ref);
        }
        views.push({ row, requestedBy: ref });
      }
      return views;
    },

    async get(orgId, subject, operationId) {
      assertCan(subject, 'operations.read');
      return getView(orgId, operationId);
    },

    async logs(orgId, subject, operationId, query) {
      assertCan(subject, 'operations.read');
      const org = db.forOrg(orgId);
      if ((await org.operations.get(operationId)) === null) throw notFound();
      const items = await org.operationLogs.page(operationId, query.afterSeq, query.limit, query.attempt);
      const last = items.at(-1);
      return { items, nextAfterSeq: items.length === query.limit && last !== undefined ? last.seq : null };
    },

    async cancel(orgId, subject, operationId, opts) {
      assertCan(subject, 'operations.cancel');
      const { actor } = requester(subject);
      await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const peek = await org.operations.get(operationId);
        if (peek === null) throw notFound();
        if (peek.environmentId !== null) await org.environments.lock(peek.environmentId);
        const op = await org.operations.lock(operationId);
        if (op === null) throw notFound();
        if (op.type === 'destroy' || FINISHED.includes(op.status)) throw notCancellable();
        if (op.status === 'cancel_requested') return;

        const waiting = op.status === 'queued' || op.status === 'retry_wait';
        await svc.operation(tx, {
          organizationId: orgId,
          operationId: op.id,
          to: waiting ? 'cancelled' : 'cancel_requested',
        });
        if (waiting && op.type === 'prepare' && op.planId !== null) {
          const plan = await org.plans.lock(op.planId);
          if (plan?.status === 'preparing') {
            await svc.plan(tx, {
              organizationId: orgId,
              planId: plan.id,
              to: 'cancelled',
              reason: 'prepare_cancelled',
              trace: { correlationId: op.correlationId, causationId: op.id },
            });
          }
        }
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'operation.cancel_requested',
          target: { kind: 'operation', id: op.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { type: op.type, from: op.status },
        });
      });
      return getView(orgId, operationId);
    },

    async retry(orgId, subject, operationId, opts) {
      assertCan(subject, 'operations.retry');
      const { actor, requestedBy } = requester(subject);
      const created = await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const peek = await org.operations.get(operationId);
        if (peek === null) throw notFound();
        if (peek.environmentId !== null) await org.environments.lock(peek.environmentId);
        const op = await org.operations.lock(operationId);
        if (op === null) throw notFound();
        if (!RETRYABLE_TYPES.includes(op.type) || op.status !== 'failed' || op.failureClass !== 'retryable') {
          throw notRetryable();
        }
        const correlationId = opts?.requestId ?? newId();
        const result = { retryOfOperationId: op.id };
        let newOperationId: string;

        if (op.type === 'analyze') {
          newOperationId = deps.ids.newId();
          await org.operations.insertQueued({
            id: newOperationId,
            type: 'analyze',
            environmentId: null,
            projectId: op.projectId,
            planId: null,
            analysisId: op.analysisId,
            requestedBy,
            reason: op.reason,
            maxAttempts: OPERATION_MAX_ATTEMPTS.analyze,
            correlationId,
            result,
          });
          await enqueueOutbox(tx, {
            organizationId: orgId,
            operationId: newOperationId,
            correlationId,
            traceparent: deps.telemetry?.traceparent() ?? null,
          });
          await recordDomainEvent(tx, {
            organizationId: orgId,
            type: 'operation.queued',
            subject: { kind: 'operation', id: newOperationId },
            correlationId,
            data: {
              operationId: newOperationId,
              type: 'analyze',
              environmentId: null,
              projectId: op.projectId,
            },
          });
          if (op.analysisId !== null) {
            await org.analyses.setStatus(op.analysisId, 'queued', {
              errorCode: null,
              completedAt: null,
              operationId: newOperationId,
            });
          }
        } else {
          if (op.environmentId === null) throw notRetryable();
          // ENVIRONMENT_BUSY when another operation holds the mutex.
          const claim = await svc.claimEnvironmentMutex(tx, {
            organizationId: orgId,
            environmentId: op.environmentId,
            operation: {
              type: op.type,
              requestedBy,
              reason: op.reason,
              correlationId,
              causationId: op.id,
            },
          });
          newOperationId = claim.operationId;
          await org.operations.updateStatus(newOperationId, 'queued', 'queued', { result });
        }
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'operation.retry_requested',
          target: { kind: 'operation', id: op.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { type: op.type, newOperationId },
        });
        return newOperationId;
      });
      return getView(orgId, created);
    },
  };
}
