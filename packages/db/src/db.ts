import { AppError, NOOP_TELEMETRY, isUuid } from '@cloudforge/core';
import type { Telemetry } from '@cloudforge/core';
import { aiUsageRepository } from './repositories/global/ai-usage.js';
import { eventCursorsRepository } from './repositories/global/event-cursors.js';
import { apiKeysLookupRepository } from './repositories/global/api-keys-lookup.js';
import { githubInstallationsLookupRepository } from './repositories/global/github-installations-lookup.js';
import { inboundWebhooksRepository } from './repositories/global/inbound-webhooks.js';
import { invitationsLookupRepository } from './repositories/global/invitations-lookup.js';
import { organizationsRepository } from './repositories/global/organizations.js';
import { sessionsRepository } from './repositories/global/sessions.js';
import { usersRepository } from './repositories/global/users.js';
import { webhookDispatchRepository } from './repositories/global/webhook-dispatch.js';
import { webhooksRepository } from './repositories/tenant/webhooks.js';
import { aiRequestsRepository } from './repositories/tenant/ai-requests.js';
import { aiDiagnosesRepository } from './repositories/tenant/ai-diagnoses.js';
import { aiProposalsRepository } from './repositories/tenant/ai-proposals.js';
import { apiKeysRepository } from './repositories/tenant/api-keys.js';
import { idempotencyRepository } from './repositories/tenant/idempotency.js';
import { auditRepository } from './repositories/tenant/audit.js';
import { invitationsRepository } from './repositories/tenant/invitations.js';
import { membershipsRepository } from './repositories/tenant/memberships.js';
import { orgPoliciesRepository } from './repositories/tenant/org-policies.js';
import { secretsRepository } from './repositories/tenant/secrets.js';
import { analysesRepository } from './repositories/tenant/analyses.js';
import { repositorySnapshotsRepository } from './repositories/tenant/repository-snapshots.js';
import { executionPlansRepository } from './repositories/tenant/execution-plans.js';
import { artifactsRepository } from './repositories/tenant/artifacts.js';
import { componentOverridesRepository } from './repositories/tenant/component-overrides.js';
import { domainEventsRepository } from './repositories/tenant/domain-events.js';
import { resourcesRepository } from './repositories/tenant/resources.js';
import { specRevisionsRepository } from './repositories/tenant/spec-revisions.js';
import { specsRepository } from './repositories/tenant/specs.js';
import { approvalsRepository } from './repositories/tenant/approvals.js';
import { operationAttemptsRepository } from './repositories/tenant/operation-attempts.js';
import { operationLogsRepository } from './repositories/tenant/operation-logs.js';
import { operationsRepository } from './repositories/tenant/operations.js';
import { plansRepository } from './repositories/tenant/plans.js';
import { environmentsRepository } from './repositories/tenant/environments.js';
import { githubInstallationsTenantRepository } from './repositories/tenant/github-installations.js';
import { projectsRepository } from './repositories/tenant/projects.js';
import { repositoriesRepository } from './repositories/tenant/repositories.js';
import { targetsRepository } from './repositories/tenant/targets.js';
import { createPrismaClient, disconnect } from './client.js';
import { registerClient } from './tx.js';
import type { TxDb } from './tx.js';
import type { Client, GlobalRepositories, TenantRepositories } from './types.js';

const DEFAULT_TX_TIMEOUT_MS = 10_000;

/** The database handle apps use. Tenant data is reachable only through `forOrg`. */
export type Db = {
  global: GlobalRepositories;
  forOrg(organizationId: string): TenantRepositories;
  /** Runs `fn` in one ReadCommitted transaction (default timeout 10 s). Any error rolls everything back. */
  withTransaction<T>(fn: (tx: TxDb) => Promise<T>, opts?: { timeoutMs?: number }): Promise<T>;
  /** Only for documented SQL helpers (leases, SKIP LOCKED). Never for tenant data access. */
  raw: { query<T>(sql: string, params: unknown[]): Promise<T[]> };
  close(): Promise<void>;
};

function globalRepositories(c: Client): GlobalRepositories {
  return {
    users: usersRepository(c),
    sessions: sessionsRepository(c),
    organizations: organizationsRepository(c),
    inboundWebhooks: inboundWebhooksRepository(c),
    githubInstallations: githubInstallationsLookupRepository(c),
    invitationsLookup: invitationsLookupRepository(c),
    apiKeysLookup: apiKeysLookupRepository(c),
    eventCursors: eventCursorsRepository(c),
    aiUsage: aiUsageRepository(c),
    webhookDispatch: webhookDispatchRepository(c),
  };
}

function tenantRepositories(c: Client, organizationId: string): TenantRepositories {
  if (!isUuid(organizationId)) throw new AppError('INTERNAL', 'forOrg requires an organization id (UUID)');
  return {
    memberships: membershipsRepository(c, organizationId),
    invitations: invitationsRepository(c, organizationId),
    apiKeys: apiKeysRepository(c, organizationId),
    orgPolicies: orgPoliciesRepository(c, organizationId),
    audit: auditRepository(c, organizationId),
    idempotency: idempotencyRepository(c, organizationId),
    targets: targetsRepository(c, organizationId),
    secrets: secretsRepository(c, organizationId),
    repositories: repositoriesRepository(c, organizationId),
    environments: environmentsRepository(c, organizationId),
    plans: plansRepository(c, organizationId),
    executionPlans: executionPlansRepository(c, organizationId),
    artifacts: artifactsRepository(c, organizationId),
    approvals: approvalsRepository(c, organizationId),
    operations: operationsRepository(c, organizationId),
    operationAttempts: operationAttemptsRepository(c, organizationId),
    operationLogs: operationLogsRepository(c, organizationId),
    specs: specsRepository(c, organizationId),
    specRevisions: specRevisionsRepository(c, organizationId),
    analyses: analysesRepository(c, organizationId),
    snapshots: repositorySnapshotsRepository(c, organizationId),
    componentOverrides: componentOverridesRepository(c, organizationId),
    resources: resourcesRepository(c, organizationId),
    domainEvents: domainEventsRepository(c, organizationId),
    githubInstallations: githubInstallationsTenantRepository(c, organizationId),
    projects: projectsRepository(c, organizationId),
    aiRequests: aiRequestsRepository(c, organizationId),
    aiProposals: aiProposalsRepository(c, organizationId),
    aiDiagnoses: aiDiagnosesRepository(c, organizationId),
    webhooks: webhooksRepository(c, organizationId),
  };
}

/**
 * Creates the database handle: global repositories, tenant-scoped repositories and transactions.
 *
 * @see docs/architecture/adr/ADR-0005-multi-tenancy.md
 */
export function createDb(opts: { url: string; poolSize: number; telemetry?: Telemetry }): Db {
  const telemetry = opts.telemetry ?? NOOP_TELEMETRY;
  const client = createPrismaClient({ url: opts.url, poolSize: opts.poolSize });
  const db: Db = {
    global: globalRepositories(client),
    forOrg: (organizationId) => tenantRepositories(client, organizationId),
    withTransaction: (fn, o) =>
      telemetry.withSpan('db.transaction', {}, () =>
        client.$transaction(
          (tx) => {
            const txDb: TxDb = {
              global: globalRepositories(tx),
              forOrg: (organizationId) => tenantRepositories(tx, organizationId),
              tx,
            };
            return fn(registerClient(txDb, tx));
          },
          { isolationLevel: 'ReadCommitted', timeout: o?.timeoutMs ?? DEFAULT_TX_TIMEOUT_MS },
        ),
      ),
    raw: { query: (sql, params) => client.$queryRawUnsafe(sql, ...params) },
    close: () => disconnect(client),
  };
  return registerClient(db, client);
}
