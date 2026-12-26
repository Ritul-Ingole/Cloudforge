import type { CreatePlanRequest, PrincipalRef } from '@cloudforge/contracts';
import { MODULE_CATALOG, compile, policyVersion } from '@cloudforge/compiler';
import type { CompileInput, CompileResult } from '@cloudforge/compiler';
import { AppError, NOOP_TELEMETRY, isAppError, newId } from '@cloudforge/core';
import type { AppErrorDetail } from '@cloudforge/core';
import { appendAudit, recordDomainEvent } from '@cloudforge/db';
import type {
  ApprovalRow,
  EnvironmentRow,
  ExecutionPlanRow,
  OperationRow,
  PlanRow,
  TxDb,
} from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { assertTransition } from '../domain/state-machines.js';
import type { RepoProviderPort } from '../ports/repo-provider.js';
import { actorOf, auditActor } from './audit-actor.js';
import { buildCompileInput } from './compile-context.js';
import { costStatusOf, principalRef } from './environments.js';
import { createTransitionService } from './transitions.js';

export type OperationView = { row: OperationRow; requestedBy: PrincipalRef };

export type PlanView = {
  row: PlanRow;
  executionPlan: ExecutionPlanRow | null;
  activeApproval: { row: ApprovalRow; approver: PrincipalRef } | null;
  createdBy: PrincipalRef;
};

export type PlanService = {
  /**
   * Compiles and stores a plan. A rejected plan is stored too; the call then throws the 422 error
   * (`details[0].meta.planId`) after the plan is committed.
   */
  create(
    orgId: string,
    subject: AuthzSubject,
    environmentId: string,
    input: CreatePlanRequest,
    opts?: { requestId?: string | null },
  ): Promise<PlanView>;
  list(
    orgId: string,
    subject: AuthzSubject,
    environmentId: string,
    after: { k: string; id: string } | null,
    take: number,
  ): Promise<PlanRow[]>;
  get(orgId: string, subject: AuthzSubject, planId: string): Promise<PlanView>;
  /** Queues the prepare operation of a `compiled`, still open plan. */
  prepare(
    orgId: string,
    subject: AuthzSubject,
    planId: string,
    opts?: { requestId?: string | null },
  ): Promise<{ plan: PlanView; operation: OperationView }>;
  cancel(orgId: string, subject: AuthzSubject, planId: string): Promise<PlanView>;
};

const COST_LIMIT_RULES: readonly string[] = ['P-COST-HOURLY-MAX', 'P-COST-TOTAL-MAX'];

/**
 * The error code for an infeasible plan, from its deny rule IDs: `COST_UNKNOWN` when `P-COST-KNOWN`
 * is the only deny, `POLICY_DENIED` when any deny is not a cost limit, else `PLAN_INFEASIBLE`.
 *
 * @see docs/specs/POLICY_AND_COST.md
 */
export function infeasibleCode(
  denies: readonly string[],
): 'COST_UNKNOWN' | 'POLICY_DENIED' | 'PLAN_INFEASIBLE' {
  if (denies.length === 1 && denies[0] === 'P-COST-KNOWN') return 'COST_UNKNOWN';
  if (denies.some((rule) => !COST_LIMIT_RULES.includes(rule))) return 'POLICY_DENIED';
  return 'PLAN_INFEASIBLE';
}

const REJECTION_MESSAGES = {
  COMPILE_FAILED: 'The spec could not be compiled for this environment.',
  COST_UNKNOWN: 'The cost of this plan cannot be determined and the policy requires it.',
  POLICY_DENIED: 'The plan violates the organization policy.',
  PLAN_INFEASIBLE: 'The plan cannot be built within the given constraints.',
} as const;

/** Only primitive values survive into error details. */
function primitiveMeta(meta: Record<string, unknown> | undefined): AppErrorDetail['meta'] {
  if (meta === undefined) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const key of Object.keys(meta).sort()) {
    const value = meta[key];
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The 422 error for a rejected outcome. The first detail is fixed (`plan.rejected`, `meta.planId`),
 * followed by the issues and the denying policy results.
 *
 * @see docs/specs/API.md#9-plans-and-approvals
 */
export function rejectionOf(result: CompileResult, planId: string): AppError {
  const first: AppErrorDetail = {
    code: 'plan.rejected',
    message: 'The plan was rejected and stored for review.',
    meta: { planId },
  };
  const issues = result.document.issues.map((i): AppErrorDetail => ({
    ...(i.path === undefined ? {} : { path: i.path }),
    code: i.code,
    message: i.message,
    ...(i.meta === undefined ? {} : { meta: primitiveMeta(i.meta) ?? {} }),
  }));
  if (!result.ok) {
    return new AppError('COMPILE_FAILED', REJECTION_MESSAGES.COMPILE_FAILED, { details: [first, ...issues] });
  }
  const denied = result.document.selected.policy.filter((p) => p.outcome === 'deny');
  const code = infeasibleCode(denied.map((p) => p.ruleId));
  const policy = denied.map((p): AppErrorDetail => ({
    ...(p.path === undefined ? {} : { path: p.path }),
    code: p.ruleId,
    message: p.message,
  }));
  return new AppError(code, REJECTION_MESSAGES[code], { details: [first, ...issues, ...policy] });
}

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);
const busy = (): AppError =>
  new AppError('ENVIRONMENT_BUSY', 'The environment already has an active operation.');
const notReady = (): AppError => new AppError('PLAN_NOT_READY', 'The plan is not ready for this action.');

const BLOCKED_STATES: readonly EnvironmentRow['status'][] = ['deleting', 'deleted', 'needs_intervention'];

/**
 * Plan creation rules, in this order: environment state (owner decision: `needs_intervention` is
 * refused like `deleting` and `deleted`), then busy (an apply, destroy or reconcile is active, or the
 * open plan is applying). An active `prepare` is allowed; the new plan supersedes it.
 */
function assertPlannable(env: EnvironmentRow, active: OperationRow | null, openPlan: PlanRow | null): void {
  if (BLOCKED_STATES.includes(env.status) || env.deleteRequestedAt !== null) {
    throw new AppError(
      'ENVIRONMENT_STATE_INVALID',
      'The environment cannot take a new plan in its current state.',
    );
  }
  if ((active !== null && active.type !== 'prepare') || openPlan?.status === 'applying') throw busy();
}

/**
 * Plan use cases: compile and store, prepare, cancel, read.
 *
 * @see docs/specs/API.md#9-plans-and-approvals
 */
export function createPlanService(deps: ServiceDeps & { provider: RepoProviderPort }): PlanService {
  const { db, provider } = deps;
  const svc = createTransitionService(deps);

  async function view(orgId: string, row: PlanRow): Promise<PlanView> {
    const org = db.forOrg(orgId);
    const executionPlan =
      row.executionPlanId === null ? null : await org.plans.getExecutionPlan(row.executionPlanId);
    const [approval] = await org.approvals.listActiveByPlan(row.id);
    return {
      row,
      executionPlan,
      activeApproval:
        approval === undefined
          ? null
          : {
              row: approval,
              approver: await principalRef(db, orgId, {
                userId: approval.approverUserId,
                apiKeyId: approval.approverApiKeyId,
              }),
            },
      createdBy: await principalRef(db, orgId, {
        userId: row.createdByUserId,
        apiKeyId: row.createdByApiKeyId,
      }),
    };
  }

  /** `user:<id>` and `api_key:<id>` as a reference; anything else is the system. */
  async function requestedByRef(orgId: string, requestedBy: string): Promise<PrincipalRef> {
    const [kind, id] = requestedBy.split(':');
    return principalRef(db, orgId, {
      userId: kind === 'user' && id !== undefined ? id : null,
      apiKeyId: kind === 'api_key' && id !== undefined ? id : null,
    });
  }

  async function activeOf(tx: Pick<TxDb, 'forOrg'>, orgId: string, env: EnvironmentRow) {
    const org = tx.forOrg(orgId);
    return {
      active: env.activeOperationId === null ? null : await org.operations.get(env.activeOperationId),
      openPlan: env.openPlanId === null ? null : await org.plans.get(env.openPlanId),
    };
  }

  /** A running prepare asks to stop, a waiting one is cancelled. */
  async function cancelPrepare(tx: TxDb, orgId: string, op: OperationRow): Promise<void> {
    if (op.status === 'queued' || op.status === 'retry_wait') {
      await svc.operation(tx, { organizationId: orgId, operationId: op.id, to: 'cancelled' });
    } else if (op.status === 'running') {
      await svc.operation(tx, { organizationId: orgId, operationId: op.id, to: 'cancel_requested' });
    }
  }

  return {
    async create(orgId, subject, environmentId, input, opts) {
      assertCan(subject, 'plans.create');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      const requestedBy =
        actor.kind === 'user'
          ? `user:${actor.userId}`
          : actor.kind === 'api_key'
            ? `api_key:${actor.apiKeyId}`
            : 'system:api';
      const org = db.forOrg(orgId);

      // Cheap checks first, without a lock, so a refused request never calls GitHub.
      const pre = await org.environments.get(environmentId);
      if (pre === null) throw notFound('Environment');
      const state = await activeOf(db, orgId, pre);
      assertPlannable(pre, state.active, state.openPlan);

      let commitSha = input.commitSha;
      if (commitSha === undefined) {
        const project = await org.projects.get(pre.projectId);
        const repository = project === null ? null : await org.repositories.get(project.repositoryId);
        if (repository === null) throw notFound('Repository');
        commitSha = (await provider.resolveRef(repository, { type: pre.refType, name: pre.refName }))
          .commitSha;
      }
      const resolvedCommit = commitSha;

      const outcome = await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const env = await scoped.environments.lock(environmentId);
        if (env === null) throw notFound('Environment');
        const { active, openPlan } = await activeOf(tx, orgId, env);
        assertPlannable(env, active, openPlan);

        const revision =
          input.specRevisionId === undefined
            ? await scoped.specRevisions.latest(env.specId)
            : await scoped.specRevisions.get(input.specRevisionId);
        if (revision === null || revision.specId !== env.specId) throw notFound('Spec revision');

        const compileInput: CompileInput = await buildCompileInput({
          tx,
          organizationId: orgId,
          environment: env,
          specRevision: revision,
          commitSha: resolvedCommit,
          ...(input.planningProfile === undefined ? {} : { requestedProfile: input.planningProfile }),
          action: env.lastAppliedPlanId === null ? 'create' : 'update',
        });
        const compileStarted = deps.clock.now().getTime();
        const result = await (deps.telemetry ?? NOOP_TELEMETRY).withSpan('compile', {}, () =>
          Promise.resolve(compile(compileInput)),
        );
        (deps.telemetry ?? NOOP_TELEMETRY).record(
          'cf_compile_duration_seconds',
          (deps.clock.now().getTime() - compileStarted) / 1000,
          { status: !result.ok ? 'rejected' : result.status === 'infeasible' ? 'infeasible' : 'feasible' },
        );

        const rejected = !result.ok || result.status === 'infeasible';
        const error = rejected ? rejectionOf(result, '') : null;
        const status = rejected ? 'rejected' : 'compiled';
        assertTransition('plan', null, status);

        const doc = result.document;
        const cost = result.ok ? result.document.selected.cost : null;
        const plan = await scoped.plans.insert({
          environmentId: env.id,
          specRevisionId: revision.id,
          action: compileInput.action,
          status,
          statusReason: error === null ? null : error.code,
          commitSha: resolvedCommit,
          planningProfile: compileInput.requestedProfile,
          compilerVersion: doc.compilerVersion,
          catalogVersion: result.ok ? result.document.catalogVersion : MODULE_CATALOG.version,
          policyVersion: result.ok
            ? result.document.policyVersion
            : policyVersion(compileInput.orgPolicy.version),
          pricingVersion: result.ok
            ? result.document.pricingVersion
            : (compileInput.pricing?.version ?? 'none'),
          planDigest: result.ok ? result.planDigest : null,
          document: doc,
          costHourlyUsd: cost?.hourlyUsd ?? null,
          costTotalUsd: cost?.totalUsd ?? null,
          costStatus: cost?.status ?? 'unknown',
          createdByUserId: actor.kind === 'user' ? actor.userId : null,
          createdByApiKeyId: actor.kind === 'api_key' ? actor.apiKeyId : null,
        });
        await recordDomainEvent(tx, {
          organizationId: orgId,
          type: 'plan.created',
          subject: { kind: 'plan', id: plan.id },
          environmentId: env.id,
          correlationId: opts?.requestId ?? null,
          data: {
            planId: plan.id,
            environmentId: env.id,
            status,
            planDigest: plan.planDigest,
            costStatus: costStatusOf(plan.costStatus),
          },
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'plan.created',
          target: { kind: 'plan', id: plan.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { environmentId: env.id, status },
        });
        if (rejected) return { planId: plan.id, rejection: rejectionOf(result, plan.id) };

        // Order matters: supersede the old plan, stop its prepare, then try for the mutex.
        await svc.claimOpenPlan(tx, { organizationId: orgId, environmentId: env.id, planId: plan.id });
        if (active !== null && active.type === 'prepare') await cancelPrepare(tx, orgId, active);
        if (input.prepare) {
          let claimed: string | null = null;
          try {
            claimed = (
              await svc.claimEnvironmentMutex(tx, {
                organizationId: orgId,
                environmentId: env.id,
                operation: {
                  type: 'prepare',
                  planId: plan.id,
                  requestedBy,
                  correlationId: opts?.requestId ?? newId(),
                },
              })
            ).operationId;
          } catch (err) {
            // Busy leaves the plan `compiled`; the claim throws before it writes anything.
            if (!(isAppError(err) && err.code === 'ENVIRONMENT_BUSY')) throw err;
          }
          if (claimed !== null)
            await svc.plan(tx, { organizationId: orgId, planId: plan.id, to: 'preparing' });
        }
        return { planId: plan.id, rejection: null };
      });

      if (outcome.rejection !== null) throw outcome.rejection;
      const stored = await org.plans.get(outcome.planId);
      if (stored === null) throw notFound('Plan');
      return view(orgId, stored);
    },

    async list(orgId, subject, environmentId, after, take) {
      assertCan(subject, 'environments.read');
      const org = db.forOrg(orgId);
      if ((await org.environments.get(environmentId)) === null) throw notFound('Environment');
      return org.plans.listByEnvironment(environmentId, { after, take });
    },

    async get(orgId, subject, planId) {
      assertCan(subject, 'environments.read');
      const row = await db.forOrg(orgId).plans.get(planId);
      if (row === null) throw notFound('Plan');
      return view(orgId, row);
    },

    async prepare(orgId, subject, planId, opts) {
      assertCan(subject, 'plans.create');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      const requestedBy =
        actor.kind === 'user'
          ? `user:${actor.userId}`
          : actor.kind === 'api_key'
            ? `api_key:${actor.apiKeyId}`
            : 'system:api';
      const operationId = await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const peek = await org.plans.get(planId);
        if (peek === null) throw notFound('Plan');
        const env = await org.environments.lock(peek.environmentId);
        if (env === null) throw notFound('Environment');
        const plan = await org.plans.lock(planId);
        if (plan === null) throw notFound('Plan');
        if (plan.status !== 'compiled' || env.openPlanId !== plan.id) throw notReady();
        if (BLOCKED_STATES.includes(env.status) || env.deleteRequestedAt !== null) {
          throw new AppError(
            'ENVIRONMENT_STATE_INVALID',
            'The environment cannot prepare a plan in its current state.',
          );
        }
        const claim = await svc.claimEnvironmentMutex(tx, {
          organizationId: orgId,
          environmentId: env.id,
          operation: {
            type: 'prepare',
            planId: plan.id,
            requestedBy,
            correlationId: opts?.requestId ?? newId(),
          },
        });
        await svc.plan(tx, { organizationId: orgId, planId: plan.id, to: 'preparing' });
        return claim.operationId;
      });
      const row = await db.forOrg(orgId).plans.get(planId);
      const operation = await db.forOrg(orgId).operations.get(operationId);
      if (row === null || operation === null) throw notFound('Plan');
      return {
        plan: await view(orgId, row),
        operation: { row: operation, requestedBy: await requestedByRef(orgId, operation.requestedBy) },
      };
    },

    async cancel(orgId, subject, planId) {
      assertCan(subject, 'plans.cancel');
      await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        const peek = await org.plans.get(planId);
        if (peek === null) throw notFound('Plan');
        if ((await org.environments.lock(peek.environmentId)) === null) throw notFound('Environment');
        const plan = await org.plans.lock(planId);
        if (plan === null) throw notFound('Plan');
        if (plan.status !== 'compiled' && plan.status !== 'awaiting_approval') throw notReady();
        await svc.plan(tx, { organizationId: orgId, planId, to: 'cancelled', reason: 'user_cancelled' });
      });
      const row = await db.forOrg(orgId).plans.get(planId);
      if (row === null) throw notFound('Plan');
      return view(orgId, row);
    },
  };
}
