import { AnalysisResultSchema } from '@cloudforge/contracts';
import type { AnalysisResult, ComponentOverridesDoc, CreateAnalysisRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { enqueueOutbox, recordDomainEvent } from '@cloudforge/db';
import type { AnalysisWithSnapshot, Db, TxDb } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { OPERATION_MAX_ATTEMPTS } from '../domain/state-machines.js';
import type { AnalysisToolsPort } from '../ports/analysis-tools.js';
import type { RepoProviderPort } from '../ports/repo-provider.js';
import { actorOf } from './audit-actor.js';
import { principalRef } from './environments.js';
import type { OperationView } from './plans.js';

/** The analysis row with its snapshot, and its result with the project's overrides applied. */
export type AnalysisView = { row: AnalysisWithSnapshot; effective: AnalysisResult | null };

export type AnalysisService = {
  /**
   * Pins the analysis to the commit the ref points to now and queues the `analyze` operation. The ref is
   * resolved before the transaction; a failure there is the response (`502`, or `422 REPO_TOO_LARGE`
   * for a fixture over the limits). Concurrent analyses of one project are allowed.
   */
  create(
    orgId: string,
    subject: AuthzSubject,
    projectId: string,
    input: CreateAnalysisRequest,
    opts?: { requestId?: string | null },
  ): Promise<{ analysis: AnalysisView; operation: OperationView }>;
  /** Newest first. */
  list(
    orgId: string,
    subject: AuthzSubject,
    projectId: string,
    after: { k: string; id: string } | null,
    take: number,
  ): Promise<AnalysisView[]>;
  get(orgId: string, subject: AuthzSubject, analysisId: string): Promise<AnalysisView>;
};

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);

/** The overrides document of a project without overrides. */
export const EMPTY_OVERRIDES: ComponentOverridesDoc = { components: {}, edges: { add: [], remove: [] } };

export function createAnalysisService(
  deps: ServiceDeps & { provider: RepoProviderPort; tools: AnalysisToolsPort; analyzerVersion: string },
): AnalysisService {
  const { db, provider, tools } = deps;

  /** Applies the project's current overrides to a stored result. A row without a result has none. */
  async function viewOf(
    reader: Pick<Db | TxDb, 'forOrg'>,
    orgId: string,
    rows: AnalysisWithSnapshot[],
  ): Promise<AnalysisView[]> {
    const org = reader.forOrg(orgId);
    const overrides = new Map<string, ComponentOverridesDoc>();
    const views: AnalysisView[] = [];
    for (const row of rows) {
      if (row.result === null) {
        views.push({ row, effective: null });
        continue;
      }
      let doc = overrides.get(row.projectId);
      if (doc === undefined) {
        const stored = await org.componentOverrides.getByProject(row.projectId);
        doc = stored === null ? EMPTY_OVERRIDES : (stored.overrides as ComponentOverridesDoc);
        overrides.set(row.projectId, doc);
      }
      views.push({ row, effective: tools.applyOverrides(AnalysisResultSchema.parse(row.result), doc) });
    }
    return views;
  }

  return {
    async create(orgId, subject, projectId, input, opts) {
      assertCan(subject, 'analyses.create');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      const requestedBy =
        actor.kind === 'user'
          ? `user:${actor.userId}`
          : actor.kind === 'api_key'
            ? `api_key:${actor.apiKeyId}`
            : `system:${actor.name}`;

      const org = db.forOrg(orgId);
      const project = await org.projects.get(projectId);
      if (project === null || project.archivedAt !== null) throw notFound('Project');
      const repo = await org.repositories.get(project.repositoryId);
      if (repo === null || repo.disconnectedAt !== null) throw notFound('Repository');

      const ref = input.ref ?? { type: 'branch' as const, name: repo.defaultBranch };
      const { commitSha } = await provider.resolveRef(repo, ref);

      const correlationId = opts?.requestId ?? deps.ids.newId();
      const analysisId = deps.ids.newId();
      const operationId = deps.ids.newId();
      await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        // Only creates the snapshot when none exists for this commit; a fetched one is never overwritten.
        const snapshot = await scoped.snapshots.ensurePlaceholder({
          repositoryId: repo.id,
          commitSha,
          refType: ref.type,
          refName: ref.name,
        });
        await scoped.analyses.create({
          id: analysisId,
          projectId,
          snapshotId: snapshot.id,
          analyzerVersion: deps.analyzerVersion,
        });
        await scoped.operations.insertQueued({
          id: operationId,
          type: 'analyze',
          environmentId: null,
          projectId,
          planId: null,
          analysisId,
          requestedBy,
          reason: null,
          maxAttempts: OPERATION_MAX_ATTEMPTS.analyze,
          correlationId,
        });
        await scoped.analyses.setOperation(analysisId, operationId);
        await enqueueOutbox(tx, {
          organizationId: orgId,
          operationId,
          correlationId,
          traceparent: deps.telemetry?.traceparent() ?? null,
        });
        await recordDomainEvent(tx, {
          organizationId: orgId,
          type: 'operation.queued',
          subject: { kind: 'operation', id: operationId },
          correlationId,
          data: { operationId, type: 'analyze', environmentId: null, projectId },
        });
      });

      const row = await org.analyses.getWithSnapshot(analysisId);
      const operation = await org.operations.get(operationId);
      if (row === null || operation === null) throw notFound('Analysis');
      return {
        analysis: (await viewOf(db, orgId, [row]))[0] as AnalysisView,
        operation: {
          row: operation,
          requestedBy: await principalRef(db, orgId, {
            userId: actor.kind === 'user' ? actor.userId : null,
            apiKeyId: actor.kind === 'api_key' ? actor.apiKeyId : null,
          }),
        },
      };
    },

    async list(orgId, subject, projectId, after, take) {
      assertCan(subject, 'projects.read');
      const org = db.forOrg(orgId);
      if ((await org.projects.get(projectId)) === null) throw notFound('Project');
      return viewOf(db, orgId, await org.analyses.listPage(projectId, after, take));
    },

    async get(orgId, subject, analysisId) {
      assertCan(subject, 'projects.read');
      const row = await db.forOrg(orgId).analyses.getWithSnapshot(analysisId);
      if (row === null) throw notFound('Analysis');
      return (await viewOf(db, orgId, [row]))[0] as AnalysisView;
    },
  };
}

/**
 * What the analyze handler writes. `complete` runs inside the commit hook of the succeeded outcome, in
 * the same transaction as the operation's move to `succeeded`.
 */
export type AnalysisRunService = {
  /** `queued` to `running` at the first phase. A no-op when the analysis is already running. */
  markRunning(orgId: string, analysisId: string): Promise<void>;
  /**
   * Stores the result and emits `analysis.completed`, only while the analysis is `running`; any other
   * state throws `INTERNAL`, so the surrounding transaction rolls back. Results are never rewritten.
   */
  complete(
    tx: TxDb,
    input: {
      organizationId: string;
      analysisId: string;
      projectId: string;
      result: AnalysisResult;
      resultDigest: string;
      correlationId: string;
      causationId: string;
    },
  ): Promise<void>;
};

export function createAnalysisRunService(deps: Pick<ServiceDeps, 'db' | 'clock'>): AnalysisRunService {
  return {
    async markRunning(orgId, analysisId) {
      await deps.db.forOrg(orgId).analyses.markRunning(analysisId);
    },

    async complete(tx, input) {
      const count = await tx.forOrg(input.organizationId).analyses.complete(input.analysisId, {
        status: input.result.status,
        result: input.result,
        resultDigest: input.resultDigest,
        analyzerVersion: input.result.analyzerVersion,
        completedAt: deps.clock.now(),
      });
      if (count !== 1)
        throw new AppError('INTERNAL', 'The analysis is not running; its result was not stored.');
      await recordDomainEvent(tx, {
        organizationId: input.organizationId,
        type: 'analysis.completed',
        subject: { kind: 'analysis', id: input.analysisId },
        correlationId: input.correlationId,
        causationId: input.causationId,
        data: {
          analysisId: input.analysisId,
          projectId: input.projectId,
          status: input.result.status,
          componentCount: input.result.components.length,
          errorCode: null,
        },
      });
    },
  };
}
