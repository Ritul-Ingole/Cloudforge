import { newId } from '@cloudforge/core';
import { factories } from '@cloudforge/test-utils';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { reapExpiredLeases } from '../src/reaper/reaper.js';
import { createHarness } from './helpers.js';

const h = await createHarness();
afterAll(() => h.close());
beforeEach(() => {
  h.resetQueue();
  h.clock.set(new Date());
});

describe('lease reaper and the analysis of an analyze operation', () => {
  it('an expired lease with no attempts left fails the operation and its analysis (one analysis.completed)', async () => {
    const s = await h.seedOperation({ type: 'analyze', status: 'running', attemptCount: 3, maxAttempts: 3 });
    const project = await h.td.db.project.findFirstOrThrow({ where: { organizationId: s.organizationId } });
    const analysis = await factories.analysis(h.td.db, {
      organizationId: s.organizationId,
      projectId: project.id,
      repositoryId: project.repositoryId,
      status: 'running',
      operationId: s.operationId,
    });
    await h.td.db.operation.update({
      where: { id: s.operationId },
      data: {
        analysisId: analysis.id,
        fencingToken: 1n,
        leaseOwner: 'dead-worker',
        leaseExpiresAt: new Date(Date.now() - 200_000),
      },
    });
    await h.td.db.operationAttempt.create({
      data: {
        id: newId(),
        organizationId: s.organizationId,
        operationId: s.operationId,
        attemptNumber: 3,
        workerId: 'dead-worker',
        fencingToken: 1n,
      },
    });

    await reapExpiredLeases({ db: h.db, clock: h.clock, logger: h.deps.logger });

    expect(await h.operation(s.operationId)).toMatchObject({
      status: 'failed',
      failureCode: 'INTERNAL_WORKER_ERROR',
    });
    expect(await h.td.db.analysis.findUniqueOrThrow({ where: { id: analysis.id } })).toMatchObject({
      status: 'failed',
      errorCode: 'INTERNAL_WORKER_ERROR',
    });
    const events = await h.td.db.domainEvent.findMany({
      where: { subjectId: analysis.id, type: 'analysis.completed' },
    });
    expect(events).toHaveLength(1);
  });
});
