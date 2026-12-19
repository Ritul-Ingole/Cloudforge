import { delay, newId } from '@cloudforge/core';
import { acquireOperationLease, LeaseLostError, recordDomainEvent } from '@cloudforge/db';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { HandlerOutcome } from '../src/consumer/context.js';
import { createConsumer } from '../src/consumer/loop.js';
import { recordOutcome } from '../src/consumer/outcome.js';
import { createHarness, until } from './helpers.js';

const h = await createHarness();
afterAll(() => h.close());
beforeEach(() => {
  h.resetQueue();
});

describe('the commit hook of a succeeded outcome', () => {
  it('runs after the fenced update and before the move to succeeded, in the same transaction', async () => {
    const s = await h.seedOperation({ type: 'analyze' });
    const lease = await acquireOperationLease(h.db, {
      operationId: s.operationId,
      organizationId: s.organizationId,
      workerId: 'w1',
    });
    if (lease === null) throw new Error('no lease');
    const key = { id: s.operationId, organizationId: s.organizationId, fencingToken: lease.fencingToken };
    const seen: { status: string; leaseOwner: string | null }[] = [];
    const outcome: HandlerOutcome = {
      kind: 'succeeded',
      result: {},
      commit: async (tx) => {
        const row = await tx.forOrg(s.organizationId).operations.get(s.operationId);
        seen.push({ status: row?.status ?? 'missing', leaseOwner: row?.leaseOwner ?? null });
      },
    };
    await recordOutcome(h.deps, {
      operation: await h.operation(s.operationId),
      key,
      attemptNumber: lease.attemptCount,
      outcome,
    });
    // Lease already released by the fenced update, status not yet moved.
    expect(seen).toEqual([{ status: 'running', leaseOwner: null }]);
    expect((await h.operation(s.operationId)).status).toBe('succeeded');
  });

  it('is never called with a stale fencing token, and nothing is written', async () => {
    const s = await h.seedOperation({ type: 'analyze' });
    await acquireOperationLease(h.db, {
      operationId: s.operationId,
      organizationId: s.organizationId,
      workerId: 'w1',
    });
    await h.td.db.operation.update({ where: { id: s.operationId }, data: { status: 'queued' } });
    const second = await acquireOperationLease(h.db, {
      operationId: s.operationId,
      organizationId: s.organizationId,
      workerId: 'w2',
    });
    expect(second?.fencingToken).toBe(2n);
    const stale = { id: s.operationId, organizationId: s.organizationId, fencingToken: 1n };
    let calls = 0;
    await expect(
      recordOutcome(h.deps, {
        operation: await h.operation(s.operationId),
        key: stale,
        attemptNumber: 1,
        outcome: {
          kind: 'succeeded',
          result: {},
          commit: () => {
            calls += 1;
            return Promise.resolve();
          },
        },
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(calls).toBe(0);
    const after = await h.operation(s.operationId);
    expect([after.status, after.leaseOwner, after.finishedAt]).toEqual(['running', 'w2', null]);
    expect(await h.events(s.operationId, 'operation.succeeded')).toHaveLength(0);
  });

  it('rolls everything back, keeps the message and logs no error text when the hook throws', async () => {
    const s = await h.seedOperation({ type: 'analyze' });
    const logged: string[] = [];
    const logger = Object.create(h.deps.logger) as typeof h.deps.logger;
    logger.error = (...args: unknown[]) => {
      logged.push(JSON.stringify(args));
    };
    const deps = { ...h.deps, logger };
    let reached = false;
    const marker = newId();
    await h.queue.send([{ id: 'm0', body: h.messageBody(s) }]);
    const consumer = createConsumer(deps, {
      analyze: () =>
        Promise.resolve({
          kind: 'succeeded',
          result: {},
          commit: async (tx) => {
            // A write before the throw must be rolled back with the rest.
            await recordDomainEvent(tx, {
              organizationId: s.organizationId,
              type: 'repository.disconnected',
              subject: { kind: 'repository', id: marker },
              data: { repositoryId: marker },
            });
            reached = true;
            throw new Error('hook failed with token ghs_secret_value');
          },
        }),
    });
    consumer.start();
    await until(() => Promise.resolve(reached));
    await delay(150);
    await consumer.stop({ graceSeconds: 2 });
    expect(h.queue.inspect().inFlight).toBe(1);
    const op = await h.operation(s.operationId);
    expect([op.status, op.finishedAt]).toEqual(['running', null]);
    expect(await h.td.db.domainEvent.count({ where: { subjectId: marker } })).toBe(0);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('running');
    expect(logged.join('\n')).not.toContain('ghs_secret_value');
  });
});
