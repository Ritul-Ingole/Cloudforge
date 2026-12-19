import { createFakeClock, createLogger, newId } from '@cloudforge/core';
import { createDb } from '@cloudforge/db';
import { createTestDatabase, factories, seedGithubOrg } from '@cloudforge/test-utils';
import { afterAll, describe, expect, it } from 'vitest';
import { createAnalysisRunService } from '../src/services/analyses.js';
import { createTransitionService } from '../src/services/transitions.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 6 });
const clock = createFakeClock('2027-06-01T00:00:00Z');
const logger = createLogger({ service: 'script', level: 'silent' });
const svc = createTransitionService({ db, clock, logger, ids: { newId } });
const runs = createAnalysisRunService({ db, clock });

afterAll(async () => {
  await db.close();
  await td.drop();
});

type OpStatus = 'queued' | 'running' | 'cancel_requested' | 'retry_wait';
type AnalysisStatus = 'queued' | 'running';

/** An analysis with its analyze operation in the given states. */
async function seed(opStatus: OpStatus, analysisStatus: AnalysisStatus) {
  const s = await seedGithubOrg(td.db);
  const operationId = newId();
  const analysis = await factories.analysis(td.db, {
    organizationId: s.organizationId,
    projectId: s.projectId,
    repositoryId: s.repository.id,
    status: analysisStatus,
  });
  await td.db.operation.create({
    data: {
      id: operationId,
      organizationId: s.organizationId,
      type: 'analyze',
      status: opStatus,
      projectId: s.projectId,
      analysisId: analysis.id,
      requestedBy: 'system:test',
      maxAttempts: 3,
      attemptCount: 1,
      nextAttemptAt: opStatus === 'retry_wait' ? new Date('2027-06-01T00:01:00Z') : null,
      correlationId: newId(),
    },
  });
  await td.db.analysis.update({ where: { id: analysis.id }, data: { operationId } });
  return { orgId: s.organizationId, projectId: s.projectId, operationId, analysisId: analysis.id };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

const analysisRow = (s: Seeded) => td.db.analysis.findUniqueOrThrow({ where: { id: s.analysisId } });
const completedEvents = (s: Seeded) =>
  td.db.domainEvent.findMany({ where: { subjectId: s.analysisId, type: 'analysis.completed' } });

const move = (
  s: Seeded,
  to: 'failed' | 'cancelled' | 'succeeded' | 'queued' | 'cancel_requested',
  code?: string,
) =>
  db.withTransaction((tx) =>
    svc.operation(tx, {
      organizationId: s.orgId,
      operationId: s.operationId,
      to,
      ...(to === 'failed'
        ? {
            failure: {
              code: code ?? 'REPO_TOO_LARGE',
              class: 'non_retryable' as const,
            },
          }
        : {}),
    }),
  );

describe('terminal analyze operation without a stored result', () => {
  it('a non-retryable failure fails the analysis with the failure code and emits one analysis.completed', async () => {
    const s = await seed('running', 'running');
    await move(s, 'failed', 'REPO_TOO_LARGE');
    expect(await analysisRow(s)).toMatchObject({ status: 'failed', errorCode: 'REPO_TOO_LARGE' });
    expect((await analysisRow(s)).completedAt).not.toBeNull();
    const events = await completedEvents(s);
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({
      analysisId: s.analysisId,
      projectId: s.projectId,
      status: 'failed',
      componentCount: 0,
      errorCode: 'REPO_TOO_LARGE',
    });
  });

  it('retries exhausted: the last failure fails the analysis, earlier ones leave it running', async () => {
    const s = await seed('running', 'running');
    await db.withTransaction((tx) =>
      svc.operation(tx, {
        organizationId: s.orgId,
        operationId: s.operationId,
        to: 'retry_wait',
        nextAttemptAt: new Date('2027-06-01T00:01:00Z'),
        failure: { code: 'SOURCE_FETCH_FAILED', class: 'retryable' },
      }),
    );
    expect((await analysisRow(s)).status).toBe('running');
    expect(await completedEvents(s)).toHaveLength(0);
    await db.withTransaction((tx) =>
      svc.operation(tx, { organizationId: s.orgId, operationId: s.operationId, to: 'queued' }),
    );
    expect((await analysisRow(s)).status).toBe('running');
    await td.db.operation.update({ where: { id: s.operationId }, data: { status: 'running' } });
    await move(s, 'failed', 'SOURCE_FETCH_FAILED');
    expect(await analysisRow(s)).toMatchObject({ status: 'failed', errorCode: 'SOURCE_FETCH_FAILED' });
    expect(await completedEvents(s)).toHaveLength(1);
  });

  it('INTERNAL_WORKER_ERROR from the reaper path fails the analysis the same way', async () => {
    const s = await seed('running', 'running');
    await move(s, 'failed', 'INTERNAL_WORKER_ERROR');
    expect(await analysisRow(s)).toMatchObject({ status: 'failed', errorCode: 'INTERNAL_WORKER_ERROR' });
  });

  it('cancel while queued: CANCELLED and exactly one analysis.completed', async () => {
    const s = await seed('queued', 'queued');
    await move(s, 'cancelled');
    expect(await analysisRow(s)).toMatchObject({ status: 'failed', errorCode: 'CANCELLED' });
    expect(await completedEvents(s)).toHaveLength(1);
  });

  it('cancel while running: stays running at cancel_requested, then CANCELLED once the operation ends', async () => {
    const s = await seed('running', 'running');
    await move(s, 'cancel_requested');
    expect((await analysisRow(s)).status).toBe('running');
    expect(await completedEvents(s)).toHaveLength(0);
    await move(s, 'cancelled');
    expect(await analysisRow(s)).toMatchObject({ status: 'failed', errorCode: 'CANCELLED' });
    expect(await completedEvents(s)).toHaveLength(1);
  });

  it('a succeeded operation that stored nothing gives INTERNAL_WORKER_ERROR', async () => {
    const s = await seed('running', 'running');
    await move(s, 'succeeded');
    expect(await analysisRow(s)).toMatchObject({ status: 'failed', errorCode: 'INTERNAL_WORKER_ERROR' });
  });

  it('is idempotent: a second terminal pass changes nothing and emits nothing', async () => {
    const s = await seed('running', 'running');
    await move(s, 'failed', 'REPO_TOO_LARGE');
    const before = await analysisRow(s);
    await db.withTransaction(async (tx) => {
      const op = await tx.forOrg(s.orgId).operations.get(s.operationId);
      if (op === null) throw new Error('missing');
      const { onOperationTerminal } = await import('../src/services/intents.js');
      await onOperationTerminal(tx, svc, op);
    });
    expect(await analysisRow(s)).toEqual(before);
    expect(await completedEvents(s)).toHaveLength(1);
  });
});

describe('a stored result is never overwritten', () => {
  const result = (status: 'succeeded' | 'unsupported') => ({
    analyzerVersion: '1.0.0',
    layout: 'none' as const,
    status,
    rootPath: '.',
    commitSha: 'a'.repeat(40),
    treeDigest: 'b'.repeat(64),
    components: [],
    edges: [],
    evidence: [],
    findings: [],
    suggestions: [],
    stats: { filesScanned: 0, bytesScanned: 0 },
  });

  it('a successful store followed by the terminal transition leaves the analysis succeeded', async () => {
    const s = await seed('running', 'running');
    await db.withTransaction(async (tx) => {
      await runs.complete(tx, {
        organizationId: s.orgId,
        analysisId: s.analysisId,
        projectId: s.projectId,
        result: result('succeeded'),
        resultDigest: 'c'.repeat(64),
        correlationId: newId(),
        causationId: s.operationId,
      });
      await svc.operation(tx, { organizationId: s.orgId, operationId: s.operationId, to: 'succeeded' });
    });
    expect(await analysisRow(s)).toMatchObject({
      status: 'succeeded',
      errorCode: null,
      resultDigest: 'c'.repeat(64),
    });
    const events = await completedEvents(s);
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toMatchObject({ status: 'succeeded', componentCount: 0, errorCode: null });
  });

  it('complete throws INTERNAL when the analysis is not running, so the transaction rolls back', async () => {
    const s = await seed('running', 'queued');
    await expect(
      db.withTransaction((tx) =>
        runs.complete(tx, {
          organizationId: s.orgId,
          analysisId: s.analysisId,
          projectId: s.projectId,
          result: result('unsupported'),
          resultDigest: 'c'.repeat(64),
          correlationId: newId(),
          causationId: s.operationId,
        }),
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    expect((await analysisRow(s)).status).toBe('queued');
    expect(await completedEvents(s)).toHaveLength(0);
  });
});
