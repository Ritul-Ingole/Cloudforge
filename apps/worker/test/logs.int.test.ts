import { acquireOperationLease, createLogWriter, LeaseLostError } from '@cloudforge/db';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness, until } from './helpers.js';

const h = await createHarness();
afterAll(() => h.close());

async function leased() {
  const s = await h.seedOperation({ type: 'prepare' });
  const lease = await acquireOperationLease(h.db, {
    operationId: s.operationId,
    organizationId: s.organizationId,
    workerId: 'w',
  });
  if (lease === null) throw new Error('no lease');
  const key = {
    id: s.operationId,
    organizationId: s.organizationId,
    fencingToken: lease.fencingToken,
    attemptNumber: 1,
  };
  const lines = () =>
    h.td.db.operationLogLine.findMany({ where: { operationId: s.operationId }, orderBy: { seq: 'asc' } });
  return { s, key, lines };
}

describe('log writer', () => {
  it('redacts secrets and token-like strings before storing', async () => {
    const { key, lines } = await leased();
    const writer = createLogWriter(h.db, key);
    writer.log(
      'info',
      'password=hunter2 Bearer abc.def AKIAABCDEFGHIJKLMNOP postgres://user:pw@host/db',
      'build',
    );
    await writer.flush();
    const [line] = await lines();
    expect(line?.message).toBe(
      'password=[REDACTED] Bearer [REDACTED] [REDACTED] postgres://[REDACTED]@host/db',
    );
  });

  it('keeps lines buffered until flush, then writes them in order with increasing seq', async () => {
    const { key, lines } = await leased();
    const writer = createLogWriter(h.db, key, { flushMs: 60_000 });
    writer.log('info', 'one', null);
    writer.log('debug', 'two', 'build');
    expect(await lines()).toHaveLength(0);
    await writer.flush();
    writer.log('error', 'three', 'build');
    await writer.flush();
    expect((await lines()).map((l) => [l.seq, l.message])).toEqual([
      [1, 'one'],
      [2, 'two'],
      [3, 'three'],
    ]);
  });

  it('flushes by itself after the flush delay', async () => {
    const { key, lines } = await leased();
    const writer = createLogWriter(h.db, key, { flushMs: 30 });
    writer.log('info', 'later', null);
    await until(async () => (await lines()).length === 1);
  });

  it('flushes at once when 50 lines are buffered', async () => {
    const { key, lines } = await leased();
    const writer = createLogWriter(h.db, key, { flushMs: 60_000 });
    for (let i = 0; i < 50; i += 1) writer.log('info', `line ${String(i)}`, null);
    await until(async () => (await lines()).length === 50);
  });

  it('continues the seq of lines written by an earlier attempt', async () => {
    const { key, lines } = await leased();
    const first = createLogWriter(h.db, key);
    first.log('info', 'a', null);
    await first.flush();
    const second = createLogWriter(h.db, { ...key, attemptNumber: 2 });
    second.log('info', 'b', null);
    await second.flush();
    expect((await lines()).map((l) => [l.attemptNumber, l.seq])).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it('rejects the flush with LeaseLostError and stores nothing when the token is stale', async () => {
    const { s, key, lines } = await leased();
    await h.td.db.operation.update({
      where: { id: s.operationId },
      data: { fencingToken: { increment: 1 } },
    });
    const errors: unknown[] = [];
    const writer = createLogWriter(h.db, key, { onError: (e) => errors.push(e) });
    writer.log('info', 'lost', null);
    await expect(writer.flush()).rejects.toBeInstanceOf(LeaseLostError);
    expect(await lines()).toHaveLength(0);
    await expect(writer.flush()).resolves.toBeUndefined(); // the lost lines were dropped
  });
});
