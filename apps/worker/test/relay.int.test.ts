import { delay, newId } from '@cloudforge/core';
import { enqueueOutbox, SLOW_RETRY_AFTER_ATTEMPTS } from '@cloudforge/db';
import { QueueError } from '@cloudforge/queue';
import type { QueuePort } from '@cloudforge/queue';
import { seedEnvironment, seedGithubOrg } from '@cloudforge/test-utils';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import type { OperationHandler } from '../src/consumer/context.js';
import { createRegistry } from '../src/handlers/registry.js';
import { noopHandler, setNoopScript } from '../src/handlers/noop.js';
import { createRelay } from '../src/relay/relay.js';
import type { RelayDeps } from '../src/relay/relay.js';
import { createHarness, drained, until } from './helpers.js';

const h = await createHarness();
afterAll(() => h.close());
beforeEach(async () => {
  h.resetQueue();
  h.recorder.clear();
  // Rows of earlier tests must not leak into this one.
  await h.td.db.outboxMessage.deleteMany();
});

const relayWith = (over: Partial<RelayDeps> = {}) =>
  createRelay({ db: h.db, queue: h.queue, clock: h.clock, logger: h.deps.logger, intervalMs: 20, ...over });

/** Inserts `count` unpublished rows with distinct operation ids. Returns the outbox row ids in seq order. */
async function addRows(count: number): Promise<string[]> {
  const orgId = newId();
  await h.db.withTransaction(async (tx) => {
    for (let i = 0; i < count; i += 1) {
      await enqueueOutbox(tx, { organizationId: orgId, operationId: newId(), correlationId: newId() });
    }
  });
  const rows = await h.td.db.outboxMessage.findMany({
    where: { organizationId: orgId },
    orderBy: { seq: 'asc' },
  });
  return rows.map((r) => r.id);
}

const row = (id: string) => h.td.db.outboxMessage.findUniqueOrThrow({ where: { id } });
const unpublished = () => h.td.db.outboxMessage.count({ where: { publishedAt: null } });

async function drainQueue(): Promise<string[]> {
  const bodies: string[] = [];
  for (;;) {
    const got = await h.queue.receive(10, 0);
    if (got.length === 0) return bodies;
    bodies.push(...got.map((m) => m.body));
  }
}

const failingQueue = (message: string): QueuePort => ({
  ...h.queue,
  send: () => Promise.reject(new QueueError('QUEUE_UNAVAILABLE', message)),
});

describe('end to end', () => {
  it('a prepare operation claimed like preparePlan does reaches the queue and is run by the consumer', async () => {
    const org = await seedGithubOrg(h.td.db);
    const env = await seedEnvironment(h.td.db, org, {
      refType: 'branch',
      refName: 'main',
      status: 'pending',
    });
    // claimEnvironmentMutex is what preparePlan calls; the HTTP path is covered by the CF-042 tests.
    const { operationId } = await h.db.withTransaction((tx) =>
      h.deps.services.transitions.claimEnvironmentMutex(tx, {
        organizationId: org.organizationId,
        environmentId: env.id,
        operation: { type: 'prepare', requestedBy: 'system:test' },
      }),
    );
    expect(drained(h.queue)).toBe(true);
    await delay(5); // see addRows: available_at is rounded up to the millisecond

    setNoopScript({ outcome: { kind: 'succeeded', result: { prepared: true } } });
    const relay = relayWith();
    const consumer = createConsumer(h.deps, { ...createRegistry('test'), prepare: noopHandler }); // prepare is real since CF-050
    h.clock.set(new Date());
    expect(await relay.tickOnce()).toEqual({ sent: 1, failed: 0 });
    consumer.start();
    try {
      await until(async () => (await h.operation(operationId)).status === 'succeeded');
    } finally {
      await consumer.stop({ graceSeconds: 2 });
      setNoopScript({});
    }
    const [message] = await h.td.db.outboxMessage.findMany({ where: { organizationId: org.organizationId } });
    expect(message?.publishedAt).not.toBeNull();
    expect((await h.environment(env.id)).activeOperationId).toBeNull();
  });

  it('the started relay publishes rows by itself and stop() ends the loop', async () => {
    const relay = relayWith();
    relay.start();
    const ids = await addRows(3);
    await until(async () => (await unpublished()) === 0);
    expect(ids).toHaveLength(3);
    await relay.stop();
    await addRows(1);
    await delay(150);
    expect(await unpublished()).toBe(1);
  });
});

describe('publishing', () => {
  it('sends rows in seq order in batches of 10 with the row id as entry id and the payload as body', async () => {
    const ids = await addRows(25);
    const sizes: number[] = [];
    const entries: { id: string; body: string }[] = [];
    const spy: QueuePort = {
      ...h.queue,
      send: (messages) => {
        sizes.push(messages.length);
        entries.push(...messages);
        return h.queue.send(messages);
      },
    };
    const result = await relayWith({ queue: spy }).tickOnce();
    expect(result).toEqual({ sent: 25, failed: 0 });
    expect(sizes).toEqual([10, 10, 5]);
    expect(entries.map((e) => e.id)).toEqual(ids);
    const stored = await row(ids[0] ?? '');
    expect(entries[0]?.body).toBe(JSON.stringify(stored.payload));
    expect(stored.publishedAt).not.toBeNull();
  });

  it('two relays on 20 rows send each row once with disjoint batches', async () => {
    const ids = await addRows(20);
    const batches: string[][] = [];
    const slow: QueuePort = {
      ...h.queue,
      send: async (messages) => {
        batches.push(messages.map((m) => m.id));
        await delay(60); // keep the row locks long enough for the other relay to overlap
        return h.queue.send(messages);
      },
    };
    const [a, b] = [relayWith({ queue: slow }), relayWith({ queue: slow })];
    const [ra, rb] = await Promise.all([a.tickOnce(), b.tickOnce()]);
    expect(ra.sent + rb.sent).toBe(20);
    const all = batches.flat();
    expect(new Set(all).size).toBe(20);
    expect([...all].sort()).toEqual([...ids].sort());
    expect(new Set((await drainQueue()).map((b) => b)).size).toBe(20);
    expect(await unpublished()).toBe(0);
  });

  it('one relay never runs two ticks at once', async () => {
    await addRows(1);
    const slow: QueuePort = {
      ...h.queue,
      send: async (messages) => {
        await delay(100);
        return h.queue.send(messages);
      },
    };
    const relay = relayWith({ queue: slow });
    const [first, second] = await Promise.all([relay.tickOnce(), relay.tickOnce()]);
    expect([first.sent, second.sent].sort()).toEqual([0, 1]);
  });

  it('handles a send that takes close to the 5 s timeout', async () => {
    const [id] = await addRows(1);
    const slow: QueuePort = {
      ...h.queue,
      send: async (messages) => {
        await delay(4500);
        return h.queue.send(messages);
      },
    };
    expect(await relayWith({ queue: slow }).tickOnce()).toEqual({ sent: 1, failed: 0 });
    expect((await row(id ?? '')).publishedAt).not.toBeNull();
  }, 20_000);

  it('a send that times out counts as failed and a late success only causes a duplicate', async () => {
    const [id] = await addRows(1);
    const late: QueuePort = {
      ...h.queue,
      send: async (messages) => {
        await delay(300);
        return h.queue.send(messages);
      },
    };
    expect(await relayWith({ queue: late, sendTimeoutMs: 100 }).tickOnce()).toEqual({ sent: 0, failed: 1 });
    const failed = await row(id ?? '');
    expect([failed.publishedAt, failed.publishAttempts]).toEqual([null, 1]);
    expect(failed.lastError).toContain('timed out');
    await delay(350); // the late send lands in the queue
    expect(await relayWith().tickOnce()).toEqual({ sent: 1, failed: 0 });
    expect(await drainQueue()).toHaveLength(2);
  });
});

describe('failures', () => {
  it('a queue failure keeps the rows unpublished, counts the attempt and stores a sanitized error', async () => {
    const ids = await addRows(3);
    const result = await relayWith({
      queue: failingQueue('down token=abc123 AKIAABCDEFGHIJKLMNOP'),
    }).tickOnce();
    expect(result).toEqual({ sent: 0, failed: 3 });
    for (const id of ids) {
      const r = await row(id);
      expect([r.publishedAt, r.publishAttempts]).toEqual([null, 1]);
      expect(r.lastError).toContain('down token=[REDACTED]');
      expect(r.lastError).not.toContain('abc123');
      expect(r.lastError).not.toContain('AKIA');
    }
    // Nothing is lost: the next tick with a working queue sends them.
    expect(await relayWith().tickOnce()).toEqual({ sent: 3, failed: 0 });
    expect(await unpublished()).toBe(0);
  });

  it('cuts last_error to 500 characters', async () => {
    const [id] = await addRows(1);
    await relayWith({ queue: failingQueue('x'.repeat(2000)) }).tickOnce();
    expect((await row(id ?? '')).lastError).toHaveLength(500);
  });

  it('a failing queue does not spin: one failed batch ends the tick', async () => {
    await addRows(25);
    expect(await relayWith({ queue: failingQueue('down') }).tickOnce()).toEqual({ sent: 0, failed: 10 });
  });

  it('a partial failure marks only the rejected rows', async () => {
    const ids = await addRows(3);
    const partial: QueuePort = {
      ...h.queue,
      send: async (messages) => {
        await h.queue.send(messages.filter((m) => m.id !== ids[1]));
        return { failedIds: [ids[1] ?? ''] };
      },
    };
    expect(await relayWith({ queue: partial }).tickOnce()).toEqual({ sent: 2, failed: 1 });
    expect((await row(ids[0] ?? '')).publishedAt).not.toBeNull();
    const bad = await row(ids[1] ?? '');
    expect([bad.publishedAt, bad.publishAttempts]).toEqual([null, 1]);
    expect((await row(ids[2] ?? '')).publishedAt).not.toBeNull();
  });

  it('rows below 10 failures stay eligible at the next tick, from the 10th failure they wait 30 s', async () => {
    const [low, high] = await addRows(2);
    await h.td.db.outboxMessage.update({
      where: { id: low ?? '' },
      data: { publishAttempts: SLOW_RETRY_AFTER_ATTEMPTS - 2 },
    });
    await h.td.db.outboxMessage.update({
      where: { id: high ?? '' },
      data: { publishAttempts: SLOW_RETRY_AFTER_ATTEMPTS - 1 },
    });
    const before = Date.now();
    await relayWith({ queue: failingQueue('down') }).tickOnce();
    const a = await row(low ?? '');
    const b = await row(high ?? '');
    expect([a.publishAttempts, b.publishAttempts]).toEqual([
      SLOW_RETRY_AFTER_ATTEMPTS - 1,
      SLOW_RETRY_AFTER_ATTEMPTS,
    ]);
    expect(a.availableAt.getTime()).toBeLessThanOrEqual(before + 1000); // still eligible now
    const wait = (b.availableAt.getTime() - Date.now()) / 1000;
    expect(wait).toBeGreaterThan(25);
    expect(wait).toBeLessThanOrEqual(30.5);
    // The next tick sends the eligible row and leaves the delayed one.
    expect(await relayWith().tickOnce()).toEqual({ sent: 1, failed: 0 });
    expect((await row(high ?? '')).publishedAt).toBeNull();
  });

  it("does not report the lag gauge (the scheduler leader's outbox-lag job does) and counts publish failures", async () => {
    const withTelemetry = (over: Partial<RelayDeps> = {}) =>
      relayWith({ telemetry: h.recorder.telemetry, ...over });
    expect(await withTelemetry().tickOnce()).toEqual({ sent: 0, failed: 0 });

    const [id] = await addRows(1);
    await h.td.db
      .$executeRaw`UPDATE outbox_messages SET created_at = now() - interval '120 seconds' WHERE id = ${id}::uuid`;
    await withTelemetry({ queue: failingQueue('down') }).tickOnce();
    expect(h.recorder.sum('cf_outbox_publish_failures_total')).toBe(1);

    await withTelemetry().tickOnce();
    expect(h.recorder.sum('cf_outbox_publish_failures_total')).toBe(1);
    expect(h.recorder.samples.some((s) => s.name === 'cf_outbox_lag_seconds')).toBe(false);
    expect(h.recorder.spans).toContain('outbox.relay.batch');
  });
});

describe('FI-06 crash after send before commit', () => {
  it('FI-06 a duplicate message is consumed harmlessly: one attempt, one operation.started', async () => {
    const s = await h.seedOperation({ type: 'prepare' });
    await h.db.withTransaction((tx) =>
      enqueueOutbox(tx, {
        organizationId: s.organizationId,
        operationId: s.operationId,
        correlationId: s.correlationId,
      }),
    );
    await delay(5);
    // The relay sends, then the process "crashes" before the commit: the transaction rolls back.
    const crashing = {
      ...h.db,
      withTransaction: <T>(fn: Parameters<typeof h.db.withTransaction<T>>[0], o?: { timeoutMs?: number }) =>
        h.db.withTransaction(async (tx): Promise<T> => {
          await fn(tx);
          throw new Error('crash before commit');
        }, o),
    };
    await expect(relayWith({ db: crashing }).tickOnce()).rejects.toThrow('crash before commit');
    expect(await unpublished()).toBe(1);
    expect(h.queue.inspect().visible).toBe(1);

    // The restarted relay sends the same row again.
    expect(await relayWith().tickOnce()).toEqual({ sent: 1, failed: 0 });
    expect(h.queue.inspect().visible).toBe(2);
    expect(await unpublished()).toBe(0);

    let runs = 0;
    const handler: OperationHandler = async () => {
      runs += 1;
      await delay(100);
      return { kind: 'succeeded', result: {} };
    };
    h.clock.set(new Date());
    const consumer = createConsumer(h.deps, {
      prepare: handler,
    });
    consumer.start();
    try {
      await until(() => Promise.resolve(drained(h.queue)));
    } finally {
      await consumer.stop({ graceSeconds: 2 });
    }
    expect(runs).toBe(1);
    expect(await h.attempts(s.operationId)).toHaveLength(1);
    expect(await h.events(s.operationId, 'operation.started')).toHaveLength(1);
    expect((await h.operation(s.operationId)).status).toBe('succeeded');
  });
});
