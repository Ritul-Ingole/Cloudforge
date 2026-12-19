import { DEFAULT_ORG_POLICY, OrgPolicySettingsSchema } from '@cloudforge/contracts';
import type { DeleteReason, OrgPolicySettings } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { appendAudit, recordDomainEvent } from '@cloudforge/db';
import type { EnvironmentRow, OperationRow, TxDb } from '@cloudforge/db';
import type { Actor, ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject, Principal } from '../domain/authz.js';
import { principalRef } from './environments.js';
import type { OperationView } from './plans.js';
import { claimDestroy } from './intents.js';
import { createTransitionService } from './transitions.js';
import type { TransitionService } from './transitions.js';

const HOUR_MS = 3_600_000;
/** The hard cap on one extension, POLICY_AND_COST section 7. */
const MAX_EXTENSION_HOURS = 72;
/** Plan statuses a delete intent supersedes when nothing is running (STATE_MACHINES section 7). */
const SUPERSEDABLE_PLAN_STATUSES = ['compiled', 'preparing', 'awaiting_approval', 'approved'];

/** Who raised an intent. `type` is the audit actor type; `id` is the user, key or system name. */
export type IntentActor = { type: 'user' | 'api_key' | 'system'; id: string | null };

export type RequestDeleteInput = {
  organizationId: string;
  environmentId: string;
  reason: DeleteReason;
  actor: IntentActor;
  /** Only an admin force-destroy sets it; it is the one way to act on `needs_intervention`. */
  force?: boolean;
  requestId?: string | null;
};

export type RequestDeleteResult = { environment: EnvironmentRow; operation: OperationRow | null };

export type EnvironmentIntentService = {
  /**
   * STATE_MACHINES sections 6 and 7. Deletion is an intent plus an operation, never a direct row delete.
   * Repeating a request on a `deleting` or `deleted` environment changes nothing and returns the state.
   * Runs in the caller's transaction.
   */
  requestDelete(input: RequestDeleteInput, tx: TxDb): Promise<RequestDeleteResult>;
  /**
   * Adds `hours` to `expiresAt` within the org limits (POLICY_AND_COST section 7). Refused while the
   * environment is `deleting` or `deleted` or has a delete intent.
   */
  extend(orgId: string, actor: Actor, envId: string, hours: number): Promise<EnvironmentRow>;
  /**
   * `DELETE /environments/{id}` for an authenticated principal. A developer may delete only environments
   * they created (condition c2); an API key may delete any environment of the organization.
   */
  deleteEnvironment(
    orgId: string,
    subject: AuthzSubject,
    envId: string,
    opts?: { requestId?: string | null },
  ): Promise<OperationView | null>;
  /** `POST /environments/{id}/force-destroy`: session users only, `confirmName` must equal the name. */
  forceDestroy(
    orgId: string,
    subject: AuthzSubject,
    envId: string,
    confirmName: string,
    opts?: { requestId?: string | null },
  ): Promise<OperationView>;
};

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);
const stateInvalid = (): AppError =>
  new AppError('ENVIRONMENT_STATE_INVALID', 'The environment is not in a state that allows this request.');
const busy = (): AppError =>
  new AppError('ENVIRONMENT_BUSY', 'The environment already has an active operation.');
const versionConflict = (): AppError =>
  new AppError('VERSION_CONFLICT', 'The resource was changed by someone else.');
const extensionLimit = (): AppError =>
  new AppError('TTL_EXTENSION_EXCEEDS_LIMIT', 'The extension exceeds the limits of the organization policy.');

/** The audit and intent actor of an authenticated principal, or null for anonymous. */
function intentActorOf(principal: Principal): IntentActor | null {
  switch (principal.kind) {
    case 'user':
      return { type: 'user', id: principal.userId };
    case 'api_key':
      return { type: 'api_key', id: principal.apiKeyId };
    case 'anonymous':
      return null;
  }
}

/** The audit actor row: system actors have no id (the column is a UUID); their name goes in the metadata. */
function auditIdentity(actor: IntentActor): IntentActor {
  return actor.type === 'system' ? { type: 'system', id: null } : actor;
}

/** The audit actor of a service {@link Actor}. */
function auditActorOf(actor: Actor): IntentActor {
  switch (actor.kind) {
    case 'user':
      return { type: 'user', id: actor.userId };
    case 'api_key':
      return { type: 'api_key', id: actor.apiKeyId };
    case 'system':
      return { type: 'system', id: actor.name };
  }
}

/**
 * Moves the open plan of an environment to `superseded` when it can still be superseded. Its approvals are
 * invalidated by the transition service.
 */
async function supersedeOpenPlan(tx: TxDb, svc: TransitionService, env: EnvironmentRow): Promise<void> {
  if (env.openPlanId === null) return;
  const plan = await tx.forOrg(env.organizationId).plans.get(env.openPlanId);
  if (plan === null || !SUPERSEDABLE_PLAN_STATUSES.includes(plan.status)) return;
  await svc.plan(tx, {
    organizationId: env.organizationId,
    planId: plan.id,
    to: 'superseded',
    reason: 'delete_requested',
  });
}

/**
 * Whether a running operation can be asked to stop before its unsafe phase. Apply stops in `verify_approval`
 * and `verify_health`; prepare stops at once. An apply in `provision` (or later) runs to completion, and so
 * does a reconcile, so the delete waits for them (STATE_MACHINES section 7).
 */
function stoppableWhileRunning(op: OperationRow): boolean {
  if (op.type === 'prepare') return true;
  return (
    op.type === 'apply' &&
    (op.phase === null || op.phase === 'verify_approval' || op.phase === 'verify_health')
  );
}

/**
 * Environment intents: deletion requests (manual, API key, TTL, PR close, admin force-destroy) and extensions.
 *
 * @see docs/specs/STATE_MACHINES.md#6-intent-processing
 * @see docs/specs/STATE_MACHINES.md#7-race-resolution
 * @see docs/specs/API.md#8-environments
 */
export function createEnvironmentIntentService(deps: ServiceDeps): EnvironmentIntentService {
  const { db, clock } = deps;
  const svc = createTransitionService(deps);

  const requestDeleteIn = async (input: RequestDeleteInput, tx: TxDb): Promise<RequestDeleteResult> => {
    const org = tx.forOrg(input.organizationId);
    const env = await org.environments.lock(input.environmentId);
    if (env === null) throw notFound('Environment');
    if (env.status === 'deleted') return { environment: env, operation: null };
    if (env.status === 'deleting') {
      const active = env.activeOperationId === null ? null : await org.operations.get(env.activeOperationId);
      return { environment: env, operation: active };
    }

    // needs_intervention: only a forced destroy proceeds. Automatic requests (TTL, PR close) stop here quietly.
    if (env.status === 'needs_intervention' && input.force !== true) {
      if (input.reason === 'ttl' || input.reason === 'pr_closed')
        return { environment: env, operation: null };
      throw stateInvalid();
    }
    if (input.force === true) {
      if (env.status !== 'needs_intervention') throw stateInvalid();
      if (env.activeOperationId !== null) throw busy();
    }

    const requestedBy = `${input.actor.type}:${input.actor.id ?? ''}`;
    const trace = { correlationId: null, causationId: null };
    if (env.deleteRequestedAt === null) {
      const count = await org.environments.updateIf(
        env.id,
        { version: env.version },
        {
          deleteRequestedAt: clock.now(),
          deleteReason: input.reason,
          deleteRequestedBy: requestedBy,
        },
      );
      if (count !== 1) throw versionConflict();
      await recordDomainEvent(tx, {
        organizationId: input.organizationId,
        type: 'environment.delete_requested',
        subject: { kind: 'environment', id: env.id },
        environmentId: env.id,
        data: {
          environmentId: env.id,
          reason: input.reason,
          requestedBy: await principalRef(tx, input.organizationId, {
            userId: input.actor.type === 'user' ? input.actor.id : null,
            apiKeyId: input.actor.type === 'api_key' ? input.actor.id : null,
          }),
        },
      });
      await appendAudit(tx, {
        organizationId: input.organizationId,
        actor: auditIdentity(input.actor),
        action: 'environment.delete_requested',
        target: { kind: 'environment', id: env.id },
        outcome: 'success',
        requestId: input.requestId ?? null,
        metadata: {
          reason: input.reason,
          force: input.force === true,
          actorName: input.actor.type === 'system' ? input.actor.id : null,
        },
      });
      if (input.force === true) {
        await appendAudit(tx, {
          organizationId: input.organizationId,
          actor: auditIdentity(input.actor),
          action: 'environment.force_destroy_requested',
          target: { kind: 'environment', id: env.id },
          outcome: 'success',
          requestId: input.requestId ?? null,
          metadata: { name: env.name },
        });
      }
    }

    let current = (await org.environments.get(env.id)) ?? env;
    if (current.activeOperationId !== null) {
      const active = await org.operations.get(current.activeOperationId);
      if (active !== null && active.type !== 'destroy') {
        if (active.status === 'queued' || active.status === 'retry_wait') {
          // Not started: cancelled at once. The terminal transition finishes the plan and starts the destroy.
          if (active.type !== 'reconcile') {
            await svc.operation(tx, {
              organizationId: input.organizationId,
              operationId: active.id,
              to: 'cancelled',
            });
          }
        } else if (active.status === 'running' && stoppableWhileRunning(active)) {
          await svc.operation(tx, {
            organizationId: input.organizationId,
            operationId: active.id,
            to: 'cancel_requested',
          });
        }
        // Otherwise the operation runs to its end and the terminal transition starts the destroy.
      }
      current = (await org.environments.get(env.id)) ?? current;
      const after =
        current.activeOperationId === null ? null : await org.operations.get(current.activeOperationId);
      return { environment: current, operation: after?.type === 'destroy' ? after : null };
    }

    await supersedeOpenPlan(tx, svc, current);
    if (current.status === 'pending' && current.lastAppliedPlanId === null) {
      const resources = await org.environments.countLiveResources(current.id);
      if (resources === 0) {
        await svc.environment(tx, {
          organizationId: input.organizationId,
          environmentId: current.id,
          to: 'deleted',
          event: { reason: input.reason, ...trace },
        });
        return { environment: (await org.environments.get(env.id)) ?? current, operation: null };
      }
    }
    const operationId = await claimDestroy(tx, svc, current, {
      requestedBy,
      reason: input.reason,
      correlationId: null,
      causationId: null,
    });
    current = (await org.environments.get(env.id)) ?? current;
    const operation = await org.operations.get(operationId);
    return { environment: current, operation };
  };

  const service: EnvironmentIntentService = {
    requestDelete: requestDeleteIn,

    async extend(orgId, actor, envId, hours) {
      if (!Number.isInteger(hours) || hours < 1) {
        throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
          details: [{ path: '/hours', code: 'out_of_range', message: 'Must be a whole number of hours.' }],
        });
      }
      return db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const env = await org.environments.lock(envId);
        if (env === null) throw notFound('Environment');
        if (env.status === 'deleting' || env.status === 'deleted' || env.deleteRequestedAt !== null) {
          throw stateInvalid();
        }
        if (hours > MAX_EXTENSION_HOURS) throw extensionLimit();
        const policyRow = await org.orgPolicies.get();
        const policy: OrgPolicySettings =
          policyRow === null ? DEFAULT_ORG_POLICY : OrgPolicySettingsSchema.parse(policyRow.settings);
        if (env.extensionCount >= policy.maxExtensionsPerEnvironment) throw extensionLimit();
        const expiresAt = new Date(env.expiresAt.getTime() + hours * HOUR_MS);
        if (expiresAt.getTime() - env.createdAt.getTime() > policy.maxLifetimeHours * HOUR_MS) {
          throw extensionLimit();
        }
        const extensionCount = env.extensionCount + 1;
        const count = await org.environments.updateIf(
          env.id,
          { version: env.version },
          {
            expiresAt,
            extensionCount,
          },
        );
        if (count !== 1) throw versionConflict();
        await recordDomainEvent(tx, {
          organizationId: orgId,
          type: 'environment.expiry_extended',
          subject: { kind: 'environment', id: env.id },
          environmentId: env.id,
          data: { environmentId: env.id, expiresAt: expiresAt.toISOString(), extensionCount },
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditIdentity(auditActorOf(actor)),
          action: 'environment.extended',
          target: { kind: 'environment', id: env.id },
          outcome: 'success',
          metadata: { hours, extensionCount },
        });
        return (await org.environments.get(env.id)) ?? env;
      });
    },

    async deleteEnvironment(orgId, subject, envId, opts) {
      const actor = intentActorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      const row = await db.withTransaction(async (tx) => {
        const peek = await tx.forOrg(orgId).environments.get(envId);
        if (peek === null) throw notFound('Environment');
        assertCan(subject, 'environments.delete', {
          kind: 'environment',
          createdByUserId: peek.createdByUserId,
          createdByApiKeyId: peek.createdByApiKeyId,
        });
        const result = await requestDeleteIn(
          {
            organizationId: orgId,
            environmentId: envId,
            reason: actor.type === 'api_key' ? 'api' : 'manual',
            actor,
            requestId: opts?.requestId ?? null,
          },
          tx,
        );
        return result.operation;
      });
      if (row === null) return null;
      return {
        row,
        requestedBy: await principalRef(db, orgId, {
          userId: actor.type === 'user' ? actor.id : null,
          apiKeyId: actor.type === 'api_key' ? actor.id : null,
        }),
      };
    },

    async forceDestroy(orgId, subject, envId, confirmName, opts) {
      assertCan(subject, 'environments.force_destroy');
      if (subject.principal.kind !== 'user') {
        throw new AppError('FORBIDDEN', 'Force-destroy needs a signed-in user.');
      }
      const actor: IntentActor = { type: 'user', id: subject.principal.userId };
      const row = await db.withTransaction(async (tx) => {
        const env = await tx.forOrg(orgId).environments.get(envId);
        if (env === null) throw notFound('Environment');
        if (confirmName !== env.name) {
          throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
            details: [
              { path: '/confirmName', code: 'mismatch', message: 'Must equal the environment name.' },
            ],
          });
        }
        const result = await requestDeleteIn(
          {
            organizationId: orgId,
            environmentId: envId,
            reason: 'admin_force',
            actor,
            force: true,
            requestId: opts?.requestId ?? null,
          },
          tx,
        );
        return result.operation;
      });
      if (row === null) throw stateInvalid();
      return {
        row,
        requestedBy: await principalRef(db, orgId, { userId: actor.id, apiKeyId: null }),
      };
    },
  };

  return service;
}
