import { AppError } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { principalRef } from './environments.js';
import type { OperationView } from './plans.js';
import { createTransitionService } from './transitions.js';

export type ReconcileRequestService = {
  /**
   * `POST /environments/{id}/reconcile`: queues a reconcile operation with reason `admin`. Session users only
   * (an API key never holds the permission). `ENVIRONMENT_BUSY` while an operation is active,
   * `ENVIRONMENT_STATE_INVALID` for a deleted environment.
   */
  request(
    orgId: string,
    subject: AuthzSubject,
    envId: string,
    opts?: { requestId?: string | null },
  ): Promise<OperationView>;
};

/**
 * Admin reconcile requests.
 *
 * @see docs/specs/API.md#8-environments
 */
export function createReconcileRequestService(deps: ServiceDeps): ReconcileRequestService {
  const { db } = deps;
  const svc = createTransitionService(deps);
  return {
    async request(orgId, subject, envId, opts) {
      assertCan(subject, 'operations.reconcile');
      if (subject.principal.kind !== 'user') {
        throw new AppError('FORBIDDEN', 'Reconcile needs a signed-in user.');
      }
      const userId = subject.principal.userId;
      const row = await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const env = await org.environments.lock(envId);
        if (env === null) throw new AppError('NOT_FOUND', 'Environment not found.');
        if (env.status === 'deleted') {
          throw new AppError('ENVIRONMENT_STATE_INVALID', 'The environment is deleted.');
        }
        const { operationId } = await svc.claimEnvironmentMutex(tx, {
          organizationId: orgId,
          environmentId: envId,
          operation: { type: 'reconcile', requestedBy: `user:${userId}`, reason: 'admin' },
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: { type: 'user', id: userId },
          action: 'operation.reconcile_requested',
          target: { kind: 'operation', id: operationId },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { environmentId: envId, reason: 'admin' },
        });
        const created = await org.operations.get(operationId);
        if (created === null) throw new AppError('INTERNAL', 'The reconcile operation was not stored.');
        return created;
      });
      return { row, requestedBy: await principalRef(db, orgId, { userId, apiKeyId: null }) };
    },
  };
}
