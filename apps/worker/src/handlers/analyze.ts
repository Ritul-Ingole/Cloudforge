import type { FailureCode } from '@cloudforge/contracts';
import { analyzeSnapshot, resultDigest, SourceError } from '@cloudforge/repo-intel';
import type { AnalysisInput } from '@cloudforge/repo-intel';
import { RepoSourceUnavailableError } from '../adapters/repo-provider.js';
import type { HandlerContext, HandlerOutcome, OperationHandler } from '../consumer/context.js';

const failed = (code: FailureCode, message: string): HandlerOutcome => ({ kind: 'failed', code, message });

/**
 * Source problems map to catalog codes: too large is final, every other read problem is retried
 * (`SOURCE_FETCH_FAILED`). A repository the worker cannot reach at all (GitHub disabled) uses
 * `PROVIDER_AUTH_FAILED`, which is not retried. Anything else is left to the generic worker-error path.
 */
function sourceFailure(err: unknown): HandlerOutcome | null {
  if (err instanceof SourceError) {
    return err.code === 'REPO_TOO_LARGE'
      ? failed('REPO_TOO_LARGE', 'The repository is too large to analyse.')
      : failed('SOURCE_FETCH_FAILED', 'The repository could not be read.');
  }
  if (err instanceof RepoSourceUnavailableError) return failed('PROVIDER_AUTH_FAILED', err.message);
  return null;
}

/** A stop request seen at a phase boundary, or null to go on. */
function stopRequested(ctx: HandlerContext): HandlerOutcome | null {
  if (ctx.isCancelRequested()) return { kind: 'cancelled' };
  if (ctx.isShuttingDown()) return { kind: 'interrupted' };
  return null;
}

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * The `analyze` operation (QUEUE_AND_WORKER section 5.1): read the commit the analysis was pinned to at
 * request time, run the pure analyzer, and store the result in the same transaction that marks the
 * operation succeeded (the `commit` hook). The commit is not resolved again here.
 */
export const analyzeHandler: OperationHandler = async (ctx) => {
  const { operation: op } = ctx;
  if (op.analysisId === null || op.projectId === null) {
    return failed('INTERNAL_WORKER_ERROR', 'The analyze operation has no analysis or project.');
  }
  const { analysisId, projectId } = op;
  const orgId = op.organizationId;

  let early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('fetch_source');
  await ctx.services.analyses.markRunning(orgId, analysisId);
  const analysis = await ctx.repos.analyses.getWithSnapshot(analysisId);
  const project = await ctx.repos.projects.get(projectId);
  const repo = project === null ? null : await ctx.repos.repositories.get(project.repositoryId);
  if (analysis === null || project === null || repo === null) {
    return failed('INTERNAL_WORKER_ERROR', 'The analysis, project or repository no longer exists.');
  }

  let input: AnalysisInput;
  try {
    const source = await ctx.sources(repo);
    input = await source.readForAnalysis(analysis.snapshot.commitSha, project.rootPath);
  } catch (err) {
    const outcome = sourceFailure(err);
    if (outcome === null) throw err;
    return outcome;
  }
  // Replaces the placeholder values (or rewrites the same ones for a commit analysed before).
  await ctx.repos.snapshots.setFetched(analysis.snapshotId, {
    fileCount: input.files.length,
    totalBytes: input.files.reduce((sum, f) => sum + byteLength(f.content), 0),
    treeDigest: input.treeDigest,
  });
  await ctx.log('info', `Read ${String(input.files.length)} files at ${input.commitSha.slice(0, 7)}.`);

  early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('detect');
  const result = analyzeSnapshot(input, project.rootPath);

  early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('store');
  const digest = resultDigest(result);
  return {
    kind: 'succeeded',
    result: { analysisId, status: result.status, componentCount: result.components.length },
    commit: (tx) =>
      ctx.services.analyses.complete(tx, {
        organizationId: orgId,
        analysisId,
        projectId,
        result,
        resultDigest: digest,
        correlationId: op.correlationId,
        causationId: op.id,
      }),
  };
};
