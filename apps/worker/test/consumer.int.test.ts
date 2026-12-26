import { delay } from '@cloudforge/core';
import { acquireOperationLease, fencedUpdateOperation, LeaseLostError } from '@cloudforge/db';
import type { OperationRow } from '@cloudforge/db';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import type { HandlerOutcome, OperationHandler } from '../src/consumer/context.js';
import { recordOutcome } from '../src/consumer/outcome.js';
import type { HandlerRegistry } from '../src/handlers/registry.js';
import { createHarness, drained, until } from './helpers.js';

const h = await createHarness();
afterAll(() => h.close());
beforeEach(() => {
  h.resetQueue();
});

type Seeded = Awaited<ReturnType<typeof h.seedOperation>>;

const registryFor = (handler: OperationHandler): HandlerRegistry => ({
  analyze: handler,
  apply: handler,
  destroy: handler,
  prepare: handler,
  reconcile: handler,
});

async function sendMessage(s: Seeded, times = 1): Promise<void> {
  await h.queue.send(
    Array.from({ length: times }, (_, i) => ({ id: `m${String(i)}`, body: h.messageBody(s) })),
  );
}

/** Runs a consumer until the queue is empty (every message deleted), then stops it. */
async function runToCompletion(s: Seeded, registry: HandlerRegistry, times = 1): Promise<void> {
  h.clock.set(new Date()); // the fake clock follows the real time between runs
  await sendMessage(s, times);
  const consumer = createConsumer(h.deps, registry);
  consumer.start();
  try {
    await until(() => Promise.resolve(drained(h.queue)));
  } finally {
    expect(await consumer.stop({ graceSeconds: 2 })).toBe('clean');
  }
}

const returns =
  (outcome: HandlerOutcome): OperationHandler =>
  () =>
    Promise.resolve(outcome);

describe('duplicate and poison messages', () => {
  it('FI-01 two deliveries of one message run one attempt and write one operation.started', async () => {
    const s = await h.seedOperation();
    let runs = 0;
    await runToCompletion(
      s,
      registryFor(async () => {
        runs += 1;
        await delay(150);
        return { kind: 'succeeded', result: {} };
      }),
      2,
    );
    expect(runs).toBe(1);
    expect(await h.attempts(s.operationId)).toHaveLength(1);
    expect(await h.events(s.operationId, 'operation.started')).toHaveLength(1);
    expect((await h.operation(s.operationId)).status).toBe('succeeded');
  });

  it('FI-12 poison messages are deleted, counted and change nothing in the database', async () => {
    const before = [
      await h.td.db.operation.count(),
      await h.td.db.operationAttempt.count(),
      await h.td.db.domainEvent.count(),
    ];
    await h.queue.send([
      { id: 'a', body: 'not json at all' },
      { id: 'b', body: JSON.stringify({ messageType: 'operation.execute', operationId: 'x' }) },
      { id: 'c', body: JSON.stringify({ hello: 'world' }) },
    ]);
    const consumer = createConsumer(h.deps, registryFor(returns({ kind: 'succeeded', result: {} })));
    consumer.start();
    await until(() => Promise.resolve(drained(h.queue)));
    await consumer.stop({ graceSeconds: 2 });
    expect(h.recorder.sum('cf_queue_messages_received_total', { result: 'poison' })).toBe(3);
    expect([
      await h.td.db.operation.count(),
      await h.td.db.operationAttempt.count(),
      await h.td.db.domainEvent.count(),
    ]).toEqual(before);
  });

  it.each([
    'running',
    'cancel_requested',
    'retry_wait',
    'succeeded',
    'failed',
    'cancelled',
    'outcome_unknown',
  ] as const)('deletes the message without side effects when the operation is %s', async (status) => {
    const s = await h.seedOperation({ status });
    let runs = 0;
    await runToCompletion(
      s,
      registryFor(() => {
        runs += 1;
        return Promise.resolve({ kind: 'succeeded', result: {} });
      }),
    );
    expect(runs).toBe(0);
    expect((await h.operation(s.operationId)).status).toBe(status);
    expect(await h.attempts(s.operationId)).toHaveLength(0);
  });

  it('ignores a missing or invalid traceparent and still runs the operation', async () => {
    for (const traceparent of [undefined, 'garbage', 42]) {
      const s = await h.seedOperation();
      h.resetQueue();
      h.clock.set(new Date());
      const body = { ...(JSON.parse(h.messageBody(s)) as object), traceparent };
      await h.queue.send([{ id: 'tp', body: JSON.stringify(body) }]);
      const consumer = createConsumer(h.deps, registryFor(returns({ kind: 'succeeded', result: {} })));
      consumer.start();
      try {
        await until(() => Promise.resolve(drained(h.queue)));
      } finally {
        await consumer.stop({ graceSeconds: 2 });
      }
      expect((await h.operation(s.operationId)).status).toBe('succeeded');
    }
  });

  it('deletes the message when the operation does not exist', async () => {
    const s = await h.seedOperation();
    await h.td.db.environment.update({ where: { id: s.environmentId }, data: { activeOperationId: null } });
    await h.td.db.operation.delete({ where: { id: s.operationId } });
    await runToCompletion(s, registryFor(returns({ kind: 'succeeded', result: {} })));
  });

  it('keeps the message hidden and takes no lease while next_attempt_at is in the future', async () => {
    const s = await h.seedOperation({ nextAttemptAt: new Date(Date.now() + 60_000) });
    await sendMessage(s);
    const consumer = createConsumer(h.deps, registryFor(returns({ kind: 'succeeded', result: {} })));
    consumer.start();
    await until(() => Promise.resolve(h.queue.inspect().inFlight === 1));
    await delay(60);
    await consumer.stop({ graceSeconds: 2 });
    expect(h.queue.inspect()).toMatchObject({ inFlight: 1, visible: 0 });
    const op = await h.operation(s.operationId);
    expect([op.status, op.attemptCount]).toEqual(['queued', 0]);
  });
});

describe('leases and fencing', () => {
  it('FI-04 a failed heartbeat aborts the signal and the next setPhase throws LeaseLostError', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    let aborted = false;
    let phaseError: unknown;
    const handler: OperationHandler = async (ctx) => {
      await until(async () => (await h.attempts(s.operationId)).length === 1);
      // Another worker takes over: the token changes under this attempt.
      await h.td.db.operation.update({
        where: { id: s.operationId },
        data: { fencingToken: { increment: 1 } },
      });
      await until(() => Promise.resolve(ctx.signal.aborted));
      aborted = ctx.signal.reason instanceof LeaseLostError;
      phaseError = await ctx.setPhase('build').catch((e: unknown) => e);
      return { kind: 'succeeded', result: {} };
    };
    await sendMessage(s);
    const consumer = createConsumer(h.deps, registryFor(handler));
    consumer.start();
    await until(() => Promise.resolve(phaseError !== undefined));
    await delay(50);
    await consumer.stop({ graceSeconds: 2 });
    expect(aborted).toBe(true);
    expect(phaseError).toBeInstanceOf(LeaseLostError);
    const op = await h.operation(s.operationId);
    // No write by the stale attempt: still running, no phase, outcome not recorded, message kept.
    expect([op.status, op.phase]).toEqual(['running', null]);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('running');
    expect(h.queue.inspect().inFlight).toBe(1);
  });

  it('a fenced write with an old token fails and a stale token never reaches the transition service', async () => {
    const s = await h.seedOperation();
    const first = await acquireOperationLease(h.db, {
      operationId: s.operationId,
      organizationId: s.organizationId,
      workerId: 'w1',
    });
    expect(first?.fencingToken).toBe(1n);
    // Requeue and lease again: the token moves to 2 (what the reaper plus a new worker do).
    await h.td.db.operation.update({ where: { id: s.operationId }, data: { status: 'queued' } });
    const second = await acquireOperationLease(h.db, {
      operationId: s.operationId,
      organizationId: s.organizationId,
      workerId: 'w2',
    });
    expect(second?.fencingToken).toBe(2n);
    const stale = { id: s.operationId, organizationId: s.organizationId, fencingToken: 1n };
    const fresh = { ...stale, fencingToken: 2n };

    await expect(
      h.db.withTransaction((tx) => fencedUpdateOperation(tx, stale, { phase: 'stale' })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await h.db.withTransaction((tx) => fencedUpdateOperation(tx, fresh, { phase: 'fresh' }));
    expect((await h.operation(s.operationId)).phase).toBe('fresh');

    let transitionCalls = 0;
    const spy = {
      ...h.deps,
      services: {
        ...h.deps.services,
        transitions: {
          ...h.deps.services.transitions,
          operation: () => {
            transitionCalls += 1;
            return Promise.resolve();
          },
        },
      },
    };
    const row = await h.operation(s.operationId);
    await expect(
      recordOutcome(spy, {
        operation: row,
        key: stale,
        attemptNumber: 1,
        outcome: { kind: 'succeeded', result: {} },
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(transitionCalls).toBe(0);
    const after = await h.operation(s.operationId);
    expect([after.status, after.leaseOwner]).toEqual(['running', 'w2']);
    expect(await h.events(s.operationId, 'operation.succeeded')).toHaveLength(0);
  });

  it('the heartbeat moves the lease expiry forward', async () => {
    const s = await h.seedOperation();
    let first: Date | null = null;
    let second: Date | null = null;
    await runToCompletion(
      s,
      registryFor(async () => {
        first = (await h.operation(s.operationId)).leaseExpiresAt;
        await delay(200);
        second = (await h.operation(s.operationId)).leaseExpiresAt;
        return { kind: 'succeeded', result: {} };
      }),
    );
    expect(first).not.toBeNull();
    expect((second as Date | null)?.getTime()).toBeGreaterThan((first as Date | null)?.getTime() ?? Infinity);
  });
});

describe('FI-13 shutdown', () => {
  it('FI-13 shutdown in a safe phase requeues the operation without charging the attempt, and another worker completes it', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    let started = false;
    const interrupted: OperationHandler = async (ctx) => {
      await ctx.setPhase('fetch_source');
      started = true;
      await until(() => Promise.resolve(ctx.isShuttingDown()));
      return { kind: 'interrupted' };
    };
    await sendMessage(s);
    const first = createConsumer(h.deps, registryFor(interrupted));
    first.start();
    await until(() => Promise.resolve(started));
    expect(await first.stop({ graceSeconds: 2 })).toBe('clean');

    const op = await h.operation(s.operationId);
    expect([op.status, op.attemptCount, op.leaseOwner, op.leaseExpiresAt]).toEqual(['queued', 0, null, null]);
    expect(op.nextAttemptAt).not.toBeNull();
    const [attempt] = await h.attempts(s.operationId);
    expect([attempt?.outcome, attempt?.phaseReached]).toEqual(['interrupted', 'fetch_source']);
    expect(await h.outbox(s.operationId)).toHaveLength(1);
    expect(drained(h.queue)).toBe(true);
    expect((await h.environment(s.environmentId)).activeOperationId).toBe(s.operationId);

    // The relay (CF-045) would publish the outbox row; here the test sends the message itself.
    await runToCompletion(s, registryFor(returns({ kind: 'succeeded', result: { done: true } })));
    const done = await h.operation(s.operationId);
    expect([done.status, done.attemptCount]).toEqual(['succeeded', 1]);
    const attempts = await h.attempts(s.operationId);
    expect(attempts).toHaveLength(1);
    expect([attempts[0]?.outcome, attempts[0]?.phaseReached]).toEqual(['succeeded', 'fetch_source']);
    expect(await h.events(s.operationId, 'operation.started')).toHaveLength(1);
  });

  it('FI-13 a forced shutdown in an unsafe phase aborts the signal and records outcome_unknown', async () => {
    const s = await h.seedOperation({ type: 'apply' });
    let inProvision = false;
    const stuck: OperationHandler = async (ctx) => {
      await ctx.setPhase('provision');
      inProvision = true;
      await until(() => Promise.resolve(ctx.signal.aborted));
      return { kind: 'succeeded', result: {} };
    };
    await sendMessage(s);
    const consumer = createConsumer(h.deps, registryFor(stuck));
    consumer.start();
    await until(() => Promise.resolve(inProvision));
    expect(await consumer.stop({ graceSeconds: 0.05 })).toBe('forced');
    await until(async () => (await h.operation(s.operationId)).status === 'outcome_unknown');
    expect((await h.operation(s.operationId)).failureCode).toBe('TF_OUTCOME_UNKNOWN');
  });
});

describe('outcome mapping (QUEUE_AND_WORKER section 6)', () => {
  it('succeeded: operation succeeded, mutex released, result stored, lease cleared', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    await runToCompletion(s, registryFor(returns({ kind: 'succeeded', result: { answer: 42 } })));
    const op = await h.operation(s.operationId);
    expect([op.status, op.result, op.leaseOwner, op.finishedAt === null]).toEqual([
      'succeeded',
      { answer: 42 },
      null,
      false,
    ]);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('succeeded');
    expect((await h.environment(s.environmentId)).activeOperationId).toBeNull();
    expect(await h.events(s.operationId, 'operation.succeeded')).toHaveLength(1);
  });

  it('failed non-retryable: operation failed with the code and class', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    await runToCompletion(s, registryFor(returns({ kind: 'failed', code: 'BUILD_FAILED', message: 'boom' })));
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureCode, op.failureClass, op.failureMessage]).toEqual([
      'failed',
      'BUILD_FAILED',
      'non_retryable',
      'boom',
    ]);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('failed_permanent');
    expect((await h.environment(s.environmentId)).activeOperationId).toBeNull();
  });

  it('failed retryable with attempts left: retry_wait about 10 s later, mutex kept', async () => {
    const s = await h.seedOperation({ type: 'prepare', maxAttempts: 3 });
    await runToCompletion(
      s,
      registryFor(returns({ kind: 'failed', code: 'SOURCE_FETCH_FAILED', message: 'net' })),
    );
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureCode]).toEqual(['retry_wait', 'SOURCE_FETCH_FAILED']);
    const seconds = ((op.nextAttemptAt?.getTime() ?? 0) - Date.now()) / 1000;
    expect(seconds).toBeGreaterThan(7);
    expect(seconds).toBeLessThanOrEqual(10.5);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('failed_retryable');
    expect(await h.events(s.operationId, 'operation.retry_scheduled')).toHaveLength(1);
    expect((await h.environment(s.environmentId)).activeOperationId).toBe(s.operationId);
  });

  it('failed retryable with attempts exhausted: operation failed', async () => {
    const s = await h.seedOperation({ type: 'prepare', maxAttempts: 1 });
    await runToCompletion(
      s,
      registryFor(returns({ kind: 'failed', code: 'SOURCE_FETCH_FAILED', message: 'net' })),
    );
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureClass]).toEqual(['failed', 'retryable']);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('failed_permanent');
  });

  it('INTERNAL_WORKER_ERROR gets 2 retries: attempt 2 waits, attempt 3 fails (max_attempts is higher)', async () => {
    const retried = await h.seedOperation({ type: 'prepare', maxAttempts: 5, attemptCount: 1 });
    await runToCompletion(
      retried,
      registryFor(returns({ kind: 'failed', code: 'INTERNAL_WORKER_ERROR', message: 'oops' })),
    );
    expect((await h.operation(retried.operationId)).status).toBe('retry_wait');
    const last = await h.seedOperation({ type: 'prepare', maxAttempts: 5, attemptCount: 2 });
    await runToCompletion(
      last,
      registryFor(returns({ kind: 'failed', code: 'INTERNAL_WORKER_ERROR', message: 'oops' })),
    );
    expect((await h.operation(last.operationId)).status).toBe('failed');
  });

  it('BUILD_TIMEOUT gets one retry: attempt 1 waits, attempt 2 fails', async () => {
    const first = await h.seedOperation({ type: 'prepare', maxAttempts: 3 });
    await runToCompletion(
      first,
      registryFor(returns({ kind: 'failed', code: 'BUILD_TIMEOUT', message: 'slow' })),
    );
    expect((await h.operation(first.operationId)).status).toBe('retry_wait');
    const second = await h.seedOperation({ type: 'prepare', maxAttempts: 3, attemptCount: 1 });
    await runToCompletion(
      second,
      registryFor(returns({ kind: 'failed', code: 'BUILD_TIMEOUT', message: 'slow' })),
    );
    expect((await h.operation(second.operationId)).status).toBe('failed');
  });

  it('an apply that fails retryably in or after provision is not retried; before provision it is', async () => {
    const late = await h.seedOperation({ type: 'apply' });
    await runToCompletion(
      late,
      registryFor(async (ctx) => {
        await ctx.setPhase('provision');
        return { kind: 'failed', code: 'PROVIDER_THROTTLED', message: 'throttled' };
      }),
    );
    expect((await h.operation(late.operationId)).status).toBe('failed');
    const early = await h.seedOperation({ type: 'apply' });
    await runToCompletion(
      early,
      registryFor(async (ctx) => {
        await ctx.setPhase('verify_approval');
        return { kind: 'failed', code: 'PROVIDER_THROTTLED', message: 'throttled' };
      }),
    );
    expect((await h.operation(early.operationId)).status).toBe('retry_wait');
  });

  it('the retry delay is the backoff for the attempt with the injected jitter', async () => {
    const delaySeconds = async (attempts: number, random: number): Promise<number> => {
      h.deps.random = () => random;
      const s = await h.seedOperation({ type: 'prepare', maxAttempts: 5, attemptCount: attempts });
      await runToCompletion(
        s,
        registryFor(returns({ kind: 'failed', code: 'SOURCE_FETCH_FAILED', message: 'net' })),
      );
      const op = await h.operation(s.operationId);
      return Math.round(((op.nextAttemptAt?.getTime() ?? 0) - Date.now()) / 1000);
    };
    try {
      // attempt 1 -> 10 s, attempt 2 -> 30 s; random 0 halves it. Rounding of the clock reads adds up to 1 s.
      expect(await delaySeconds(0, 1)).toBeGreaterThanOrEqual(9);
      expect(await delaySeconds(0, 1)).toBeLessThanOrEqual(10);
      expect(await delaySeconds(0, 0)).toBeLessThanOrEqual(5);
      expect(await delaySeconds(0, 0)).toBeGreaterThanOrEqual(4);
      expect(await delaySeconds(1, 1)).toBeGreaterThanOrEqual(29);
      expect(await delaySeconds(1, 1)).toBeLessThanOrEqual(30);
    } finally {
      h.deps.random = () => 1;
    }
  });

  it('failed with an uncertain code becomes outcome_unknown', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    await runToCompletion(s, registryFor(returns({ kind: 'failed', code: 'TF_TIMEOUT', message: 'slow' })));
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureClass]).toEqual(['outcome_unknown', 'uncertain']);
  });

  it('cancelled while running goes through cancel_requested to cancelled and releases the mutex', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    await runToCompletion(s, registryFor(returns({ kind: 'cancelled' })));
    const op = await h.operation(s.operationId);
    expect([op.status, op.cancelRequestedAt === null]).toEqual(['cancelled', false]);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('cancelled');
    expect((await h.environment(s.environmentId)).activeOperationId).toBeNull();
    expect(await h.events(s.operationId, 'operation.cancelled')).toHaveLength(1);
  });

  it('outcome_unknown: operation outcome_unknown and an apply queues a reconcile operation', async () => {
    const s = await h.seedOperation({ type: 'apply' });
    await runToCompletion(
      s,
      registryFor(returns({ kind: 'outcome_unknown', code: 'TF_OUTCOME_UNKNOWN', message: 'died' })),
    );
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureCode]).toEqual(['outcome_unknown', 'TF_OUTCOME_UNKNOWN']);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('outcome_unknown');
    const env = await h.environment(s.environmentId);
    expect(env.activeOperationId).not.toBe(s.operationId);
    const next = await h.td.db.operation.findFirstOrThrow({
      where: { environmentId: s.environmentId, type: 'reconcile' },
    });
    expect([env.activeOperationId, next.status]).toEqual([next.id, 'queued']);
  });

  it('an unexpected exception in a safe phase is a retryable INTERNAL_WORKER_ERROR', async () => {
    const s = await h.seedOperation({ type: 'apply' });
    await runToCompletion(
      s,
      registryFor(async (ctx) => {
        await ctx.setPhase('verify_approval');
        throw new Error('kaboom');
      }),
    );
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureCode]).toEqual(['retry_wait', 'INTERNAL_WORKER_ERROR']);
  });

  it('an unexpected exception in an unsafe phase is outcome_unknown', async () => {
    const s = await h.seedOperation({ type: 'apply' });
    await runToCompletion(
      s,
      registryFor(async (ctx) => {
        await ctx.setPhase('provision');
        throw new Error('kaboom');
      }),
    );
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureCode]).toEqual(['outcome_unknown', 'TF_OUTCOME_UNKNOWN']);
  });

  it('an operation type without a handler fails non-retryably with "handler not implemented"', async () => {
    const s = await h.seedOperation({ type: 'reconcile', maxAttempts: 3 });
    await runToCompletion(s, {});
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureCode, op.failureClass, op.failureMessage]).toEqual([
      'failed',
      'INTERNAL_WORKER_ERROR',
      'non_retryable',
      'handler not implemented',
    ]);
  });

  it('setPhase records the phase, the phase_changed event and the attempt phase_reached', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    await runToCompletion(
      s,
      registryFor(async (ctx) => {
        await ctx.setPhase('fetch_source');
        await ctx.setPhase('build');
        await ctx.setPhase('build');
        return { kind: 'succeeded', result: {} };
      }),
    );
    const events = await h.events(s.operationId, 'operation.phase_changed');
    expect(events.map((e) => (e.data as { phase: string }).phase)).toEqual(['fetch_source', 'build']);
    expect((await h.attempts(s.operationId))[0]?.phaseReached).toBe('build');
  });

  it('a log written by the handler is stored sanitized and in order', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    await runToCompletion(
      s,
      registryFor(async (ctx) => {
        await ctx.setPhase('build');
        await ctx.log('info', 'starting build');
        await ctx.log('warn', 'using token=abcdef123456 and key AKIAABCDEFGHIJKLMNOP');
        return { kind: 'succeeded', result: {} };
      }),
    );
    const lines = await h.td.db.operationLogLine.findMany({
      where: { operationId: s.operationId },
      orderBy: { seq: 'asc' },
    });
    expect(lines.map((l) => [l.seq, l.level, l.phase])).toEqual([
      [1, 'info', 'build'],
      [2, 'warn', 'build'],
    ]);
    expect(lines[1]?.message).toBe('using token=[REDACTED] and key [REDACTED]');
  });
});

describe('outcome while cancel_requested', () => {
  type Row = [name: string, outcome: HandlerOutcome, expected: OperationRow['status']];
  const rows: Row[] = [
    ['failed retryable', { kind: 'failed', code: 'SOURCE_FETCH_FAILED', message: 'x' }, 'cancelled'],
    ['failed non-retryable', { kind: 'failed', code: 'BUILD_FAILED', message: 'x' }, 'cancelled'],
    ['interrupted', { kind: 'interrupted' }, 'cancelled'],
    ['cancelled', { kind: 'cancelled' }, 'cancelled'],
    ['succeeded', { kind: 'succeeded', result: {} }, 'succeeded'],
    [
      'outcome_unknown',
      { kind: 'outcome_unknown', code: 'TF_OUTCOME_UNKNOWN', message: 'x' },
      'outcome_unknown',
    ],
  ];
  it.each(rows)('%s becomes %s', async (_name, outcome, expected) => {
    const s = await h.seedOperation({ type: 'prepare' });
    await runToCompletion(
      s,
      registryFor(async (ctx) => {
        await h.td.db.operation.update({
          where: { id: s.operationId },
          data: { status: 'cancel_requested', cancelRequestedAt: new Date() },
        });
        await until(() => Promise.resolve(ctx.isCancelRequested()));
        return outcome;
      }),
    );
    const op = await h.operation(s.operationId);
    expect(op.status).toBe(expected);
    expect((await h.environment(s.environmentId)).activeOperationId).toBeNull();
    if (expected === 'cancelled') expect(op.attemptCount).toBe(1);
  });
});

describe('the message is deleted only after the outcome commits', () => {
  it('keeps the message and rolls the outcome back when the commit fails', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    let failNext = false;
    const faulty = {
      ...h.deps,
      db: {
        ...h.db,
        withTransaction: <T>(fn: Parameters<typeof h.db.withTransaction<T>>[0], o?: { timeoutMs?: number }) =>
          h.db.withTransaction(async (tx) => {
            const result = await fn(tx);
            if (failNext) throw new Error('commit failed');
            return result;
          }, o),
      },
    };
    await sendMessage(s);
    const consumer = createConsumer(
      faulty,
      registryFor(() => {
        failNext = true; // from here every transaction fails, including the outcome one
        return Promise.resolve({ kind: 'succeeded', result: {} });
      }),
    );
    consumer.start();
    await until(() => Promise.resolve(failNext));
    await delay(150);
    await consumer.stop({ graceSeconds: 2 });
    expect(h.queue.inspect().inFlight).toBe(1);
    const op = await h.operation(s.operationId);
    expect([op.status, op.finishedAt]).toEqual(['running', null]);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('running');
  });
});
