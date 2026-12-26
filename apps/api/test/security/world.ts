import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { registeredRoutes } from '../../src/http/route.js';
import { setupLifecycle, specYaml } from '../helpers/lifecycle.js';

/**
 * One organization (`t.org`) with a resource for every ID parameter of the API, plus a second organization
 * (`t.otherOrg`, owned by `t.stranger`). Used by the CF-078 security tests.
 */
export const DIGEST = 'a'.repeat(64);
/** The default policy with room for the many environments these tests create. */
export const ROOMY_POLICY = {
  ...DEFAULT_ORG_POLICY,
  quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
};
const COMMIT = 'c'.repeat(40);

export type RouteEntry = {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  permission: string;
};
export const routes = (): RouteEntry[] => registeredRoutes() as RouteEntry[];
export const keyOf = (r: { method: string; path: string }): string => `${r.method} ${r.path}`;

export async function buildWorld(tag: string) {
  const lc = await setupLifecycle(tag);
  const { r, t, h, db } = lc;
  const org = t.org.id;
  const at = (suffix: string): string => r.orgPath(suffix);
  // These tests create many environments.
  await db.orgPolicy.update({
    where: { organizationId: org },
    data: {
      settings: ROOMY_POLICY,
    },
  });

  /** A call that must succeed; returns the body. */
  async function ok<T>(who: typeof t.owner, method: 'post' | 'put', path: string, body: unknown): Promise<T> {
    const res = await who.agent.call(method, path, body).set('Idempotency-Key', newId());
    if (res.status >= 300)
      throw new Error(`${method} ${path}: ${String(res.status)} ${JSON.stringify(res.body)}`);
    return res.body as T;
  }

  /** A compiled plan, moved to `awaiting_approval` with an accepted execution plan, on a sim or aws target. */
  async function approvablePlan(kind: 'simulated' | 'aws'): Promise<{ planId: string; envId: string }> {
    const { envId } = await lc.simEnvironment();
    const plan = await ok<{ id: string }>(t.developer, 'post', at(`/environments/${envId}/plans`), {
      commitSha: COMMIT,
      prepare: false,
    });
    const executionPlanId = newId();
    await db.executionPlan.create({
      data: {
        id: executionPlanId,
        organizationId: org,
        planId: plan.id,
        operationId: newId(),
        status: 'accepted',
        targetKind: kind,
        executionPlanDigest: DIGEST,
        changeSummary: {},
        conformance: {},
        policyResult: [],
        imageDigests: {},
        expiresAt: new Date(Date.now() + 24 * 3_600_000),
      },
    });
    await db.plan.update({
      where: { id: plan.id },
      data: { status: 'awaiting_approval', executionPlanId, costHourlyUsd: '0.04', costStatus: 'estimated' },
    });
    if (kind === 'aws') await db.environment.update({ where: { id: envId }, data: { targetId: lc.aws.id } });
    return { planId: plan.id, envId };
  }

  const approveBody = {
    executionPlanDigest: DIGEST,
    acknowledgedCostUsdPerHour: '5',
    applyImmediately: false,
  };

  /** A failed operation with log lines. */
  async function failedOperation(): Promise<string> {
    const id = newId();
    await db.operation.create({
      data: {
        id,
        organizationId: org,
        type: 'apply',
        status: 'failed',
        phase: 'verify_health',
        requestedBy: 'system:test',
        maxAttempts: 3,
        attemptCount: 1,
        failureCode: 'HEALTH_CHECK_FAILED',
        failureClass: 'non_retryable',
        failureMessage: 'Health checks did not pass.',
        correlationId: newId(),
      },
    });
    await db.operationLogLine.create({
      data: {
        organizationId: org,
        operationId: id,
        attemptNumber: 1,
        seq: 1,
        ts: new Date(),
        level: 'warn',
        phase: 'verify_health',
        message: 'connection refused',
      },
    });
    return id;
  }

  const spec = await lc.simEnvironment();
  const approvable = await approvablePlan('simulated');
  const approved = await approvablePlan('simulated');
  const approval = await ok<{ approval: { id: string } }>(
    t.developer,
    'post',
    at(`/plans/${approved.planId}/approvals`),
    approveBody,
  );
  const invitation = await ok<{ invitation: { id: string } }>(t.owner, 'post', at('/invitations'), {
    role: 'viewer',
  });
  const apiKey = await ok<{ apiKey: { id: string } }>(t.owner, 'post', at('/api-keys'), {
    name: 'victim',
    scopes: ['read'],
  });
  await ok(t.owner, 'put', at('/secrets/victim-secret'), { value: 'victim-value' });
  const installationRecordId = newId();
  await db.githubInstallation.create({
    data: {
      id: installationRecordId,
      organizationId: org,
      installationId: 424242n,
      accountLogin: 'victim',
      accountType: 'User',
      repositorySelection: 'all',
      permissions: {},
    },
  });
  const analysis = await ok<{ analysis: { id: string } }>(
    t.developer,
    'post',
    at(`/projects/${lc.project.id}/analyses`),
    {},
  );
  const webhook = await ok<{ subscription: { id: string } }>(t.owner, 'post', at('/webhook-subscriptions'), {
    url: 'https://93.184.216.34/in',
    eventTypes: ['*'],
  });
  const proposal = await ok<{ id: string }>(t.developer, 'post', at('/ai/architect-proposals'), {
    projectId: lc.project.id,
    prompt: 'An api with a postgres database for 4 hours.',
  });
  const operationId = await failedOperation();

  const ids: Record<string, string> = {
    orgId: org,
    userId: t.viewer.id,
    invitationId: invitation.invitation.id,
    keyId: apiKey.apiKey.id,
    targetId: lc.sim.id,
    name: 'victim-secret',
    repoId: lc.repo.id,
    installationRecordId,
    projectId: lc.project.id,
    analysisId: analysis.analysis.id,
    specId: spec.specId,
    revision: '1',
    envId: spec.envId,
    planId: approvable.planId,
    approvalId: approval.approval.id,
    operationId,
    subscriptionId: webhook.subscription.id,
    proposalId: proposal.id,
  };

  /** The path with every parameter filled; an unknown parameter is a failure, never a silent skip. */
  function fill(path: string, over: Record<string, string> = {}): string {
    // The one GET that needs a query: without it the answer is 400, which would prove nothing about the ID.
    const query = path.endsWith('/refs') ? '?type=branch' : '';
    const filled = path.replace(/:(\w+)/g, (_m, name: string) => {
      const value = over[name] ?? ids[name];
      if (value === undefined) throw new Error(`no sample for :${name} in ${path}`);
      return value;
    });
    return filled + query;
  }

  const yaml = specYaml('notes-sim.yaml');
  /** A valid body per unsafe route, so a request is refused for who sends it and not for its shape. */
  const bodies: Record<string, object> = {
    'post /v1/invitations/accept': { token: 'x'.repeat(43) },
    'patch /v1/orgs/:orgId': { name: 'Changed' },
    'patch /v1/orgs/:orgId/members/:userId': { role: 'developer' },
    'post /v1/orgs/:orgId/invitations': { role: 'viewer' },
    'put /v1/orgs/:orgId/policy': { settings: {} },
    'post /v1/orgs/:orgId/targets': { name: 'more', kind: 'simulated', config: { kind: 'simulated' } },
    'patch /v1/orgs/:orgId/targets/:targetId': { enabled: false },
    'put /v1/orgs/:orgId/secrets/:name': { value: 'attacker-value' },
    'post /v1/orgs/:orgId/api-keys': { name: 'more', scopes: ['read'] },
    'post /v1/orgs/:orgId/repositories': { provider: 'local_fixture', fixtureName: 'compose-basic' },
    'patch /v1/orgs/:orgId/repositories/:repoId': { trustedForBuild: true },
    'post /v1/orgs/:orgId/projects': { repositoryId: lc.repo.id, name: 'More' },
    'patch /v1/orgs/:orgId/projects/:projectId': { name: 'Changed' },
    'post /v1/orgs/:orgId/projects/:projectId/specs': { name: 'more', contentYaml: yaml },
    'post /v1/orgs/:orgId/specs/:specId/revisions': { baseRevision: 1, contentYaml: yaml },
    'post /v1/orgs/:orgId/spec-validations': { contentYaml: yaml },
    'post /v1/orgs/:orgId/projects/:projectId/analyses': {},
    'put /v1/orgs/:orgId/projects/:projectId/component-overrides': {
      overrides: { components: {}, edges: { add: [], remove: [] } },
    },
    'post /v1/orgs/:orgId/environments': {
      projectId: lc.project.id,
      name: 'more',
      specId: spec.specId,
      ref: { type: 'branch', name: 'main' },
    },
    'post /v1/orgs/:orgId/environments/:envId/force-destroy': { confirmName: 'x' },
    'post /v1/orgs/:orgId/environments/:envId/extend': { hours: 1 },
    'post /v1/orgs/:orgId/environments/:envId/plans': { commitSha: COMMIT, prepare: false },
    'post /v1/orgs/:orgId/plans/:planId/apply': { approvalId: approval.approval.id },
    'post /v1/orgs/:orgId/plans/:planId/approvals': approveBody,
    'post /v1/orgs/:orgId/ai/architect-proposals': { projectId: lc.project.id, prompt: 'a web app' },
    'post /v1/orgs/:orgId/operations/:operationId/diagnoses': {},
    'post /v1/orgs/:orgId/webhook-subscriptions': { url: 'https://93.184.216.34/x', eventTypes: ['*'] },
    'patch /v1/orgs/:orgId/webhook-subscriptions/:subscriptionId': { description: 'changed' },
  };

  /**
   * Every table except those a refused request may still write for the caller: the denial audit row, key use and the
   * caller's own idempotency record.
   */
  async function tables(): Promise<string[]> {
    const rows = await db.$queryRawUnsafe<{ tablename: string }[]>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('audit_events', 'api_keys', 'sessions', 'idempotency_records', '_prisma_migrations')",
    );
    return rows.map((row) => row.tablename).sort();
  }

  /** A digest of the content of every table, to catch an update that leaves row counts alone. */
  async function snapshot(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const table of await tables()) {
      const [row] = await db.$queryRawUnsafe<{ digest: string | null }[]>(
        `SELECT md5(string_agg(x::text, ',' ORDER BY x::text)) AS digest FROM "${table}" x`,
      );
      out[table] = row?.digest ?? '';
    }
    return out;
  }

  return { lc, r, t, h, db, org, at, ids, fill, bodies, tables, snapshot, approvablePlan, approveBody, ok };
}
export type World = Awaited<ReturnType<typeof buildWorld>>;

/**
 * What a write needs so it can succeed: its own new resource, never one that an earlier call used up. Reads return
 * nothing and use the shared samples.
 */
export async function freshRequest(
  w: World,
  route: string,
): Promise<{ ids: Record<string, string>; body?: object }> {
  const { lc, db, t, at, ok } = w;
  const name = (): string => `f-${newId().slice(-12)}`;
  const env = async (): Promise<string> => (await lc.simEnvironment()).envId;
  const plan = async (): Promise<string> => {
    const made = await ok<{ id: string }>(t.developer, 'post', at(`/environments/${await env()}/plans`), {
      commitSha: COMMIT,
      prepare: false,
    });
    return made.id;
  };
  const project = async (): Promise<string> =>
    (
      await ok<{ id: string }>(t.developer, 'post', at('/projects'), {
        repositoryId: lc.repo.id,
        name: name(),
      })
    ).id;
  const operation = async (): Promise<string> => {
    const made = await ok<{ operation: { id: string } }>(
      t.developer,
      'post',
      at(`/plans/${await plan()}/prepare`),
      {},
    );
    return made.operation.id;
  };
  const subscription = async (): Promise<string> => {
    const made = await ok<{ subscription: { id: string } }>(t.owner, 'post', at('/webhook-subscriptions'), {
      url: 'https://93.184.216.34/in',
      eventTypes: ['*'],
    });
    return made.subscription.id;
  };
  const yaml = specYaml('notes-sim.yaml');
  const o = '/v1/orgs/:orgId';
  switch (route) {
    case `post ${o}/projects`:
      return { ids: {}, body: { repositoryId: lc.repo.id, name: name() } };
    case `post ${o}/projects/:projectId/analyses`:
      return { ids: { projectId: await project() } };
    case `post ${o}/projects/:projectId/specs`:
      return { ids: {}, body: { name: name(), contentYaml: yaml } };
    case `post ${o}/specs/:specId/revisions`:
      return { ids: { specId: (await lc.createSpec()).specId } };
    case `post ${o}/environments`: {
      const spec = await lc.createSpec();
      return {
        ids: {},
        body: {
          projectId: lc.project.id,
          name: name(),
          specId: spec.specId,
          ref: { type: 'branch', name: 'main' },
        },
      };
    }
    case `delete ${o}/environments/:envId`:
    case `post ${o}/environments/:envId/extend`:
    case `post ${o}/environments/:envId/plans`:
      return { ids: { envId: await env() } };
    case `post ${o}/plans/:planId/prepare`:
    case `post ${o}/plans/:planId/cancel`:
      return { ids: { planId: await plan() } };
    case `post ${o}/plans/:planId/approvals`:
      return { ids: { planId: (await w.approvablePlan('simulated')).planId } };
    case `post ${o}/plans/:planId/apply`: {
      const { planId } = await w.approvablePlan('simulated');
      const made = await ok<{ approval: { id: string } }>(
        t.developer,
        'post',
        at(`/plans/${planId}/approvals`),
        w.approveBody,
      );
      return { ids: { planId }, body: { approvalId: made.approval.id } };
    }
    case `post ${o}/operations/:operationId/cancel`:
      return { ids: { operationId: await operation() } };
    case `post ${o}/operations/:operationId/retry`: {
      // Only analyze, destroy and reconcile operations can be retried.
      const made = await ok<{ operation: { id: string } }>(
        t.developer,
        'post',
        at(`/projects/${await project()}/analyses`),
        {},
      );
      await db.operation.update({
        where: { id: made.operation.id },
        data: { status: 'failed', failureCode: 'INTERNAL_WORKER_ERROR', failureClass: 'retryable' },
      });
      return { ids: { operationId: made.operation.id } };
    }
    case `patch ${o}/webhook-subscriptions/:subscriptionId`:
    case `delete ${o}/webhook-subscriptions/:subscriptionId`:
    case `post ${o}/webhook-subscriptions/:subscriptionId/rotate-secret`:
    case `post ${o}/webhook-subscriptions/:subscriptionId/test`:
      return { ids: { subscriptionId: await subscription() } };
    default:
      return { ids: {} };
  }
}
