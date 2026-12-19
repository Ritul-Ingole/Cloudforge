import { createLogger, delay, newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb, createPgListener, recordDomainEvent } from '../src/index.js';
import { createTestDatabase, waitFor } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 3 });
const logger = createLogger({ service: 'script', level: 'silent' });
const org = await db.global.organizations.create({ slug: 'listener-org', name: 'Listener' });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const event = () => {
  const repositoryId = newId();
  return {
    organizationId: org.id,
    type: 'repository.disconnected' as const,
    subject: { kind: 'repository', id: repositoryId },
    data: { repositoryId },
  };
};

type Received = { channel: string; payload: string };

async function listen(extra: Partial<Parameters<typeof createPgListener>[0]> = {}) {
  const received: Received[] = [];
  const reconnects = { count: 0 };
  const listener = createPgListener({
    url: td.url,
    channels: ['cf_events'],
    logger,
    onNotification: (channel, payload) => received.push({ channel, payload }),
    onReconnect: () => {
      reconnects.count += 1;
    },
    backoffMs: { initial: 20, max: 80 },
    ...extra,
  });
  await listener.start();
  return { listener, received, reconnects };
}

describe('createPgListener', () => {
  it('T-EVT-01 delivers cf_events only after the event commits and nothing for a rollback', async () => {
    const { listener, received } = await listen();
    try {
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let inserted: () => void = () => undefined;
      const insertedP = new Promise<void>((resolve) => {
        inserted = resolve;
      });
      const committed = db.withTransaction(async (tx) => {
        await recordDomainEvent(tx, event());
        inserted();
        await hold;
      });
      await insertedP;
      await delay(150);
      expect(received).toEqual([]); // nothing before the commit
      release();
      await committed;
      await waitFor(() => Promise.resolve(received.length === 1 || undefined));
      const [first] = received;
      expect(first?.channel).toBe('cf_events');
      expect(JSON.parse(first?.payload ?? '{}')).toMatchObject({
        organizationId: org.id,
        environmentId: null,
      });

      // A rolled-back transaction notifies nobody.
      await db
        .withTransaction(async (tx) => {
          await recordDomainEvent(tx, event());
          throw new Error('rollback');
        })
        .catch(() => undefined);
      await delay(200);
      expect(received).toHaveLength(1);
    } finally {
      await listener.stop();
    }
  });

  it('reconnects after its backend is terminated, listens again and calls onReconnect', async () => {
    const name = `cf-listener-${newId().slice(-8)}`;
    const { listener, received, reconnects } = await listen({ applicationName: name });
    try {
      const pids = await db.raw.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity WHERE application_name = $1`,
        [name],
      );
      expect(pids).toHaveLength(1);
      await db.raw.query(`SELECT pg_terminate_backend($1)`, [pids[0]?.pid]);
      await waitFor(() => Promise.resolve(reconnects.count === 1 || undefined), { timeoutMs: 5000 });

      await db.withTransaction((tx) => recordDomainEvent(tx, event()));
      await waitFor(() => Promise.resolve(received.length === 1 || undefined));
      expect(reconnects.count).toBe(1);
    } finally {
      await listener.stop();
    }
  });

  it('stop() ends the connection and never reconnects, even when a reconnect was scheduled', async () => {
    const name = `cf-listener-${newId().slice(-8)}`;
    const { listener, reconnects } = await listen({
      applicationName: name,
      backoffMs: { initial: 150, max: 300 },
    });
    const count = (): Promise<number> =>
      db.raw
        .query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1`, [
          name,
        ])
        .then((rows) => rows[0]?.n ?? 0);
    expect(await count()).toBe(1);
    const [row] = await db.raw.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity WHERE application_name = $1`,
      [name],
    );
    await db.raw.query(`SELECT pg_terminate_backend($1)`, [row?.pid]); // schedules a reconnect in 150 ms
    await delay(30);
    await listener.stop();
    await delay(400);
    expect(await count()).toBe(0);
    expect(reconnects.count).toBe(0);
  });

  it('stop() closes the connection', async () => {
    const name = `cf-listener-${newId().slice(-8)}`;
    const { listener } = await listen({ applicationName: name });
    await listener.stop();
    const rows = await db.raw.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1`,
      [name],
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('start() rejects when the first connection fails', async () => {
    const listener = createPgListener({
      url: 'postgresql://cloudforge:cloudforge@127.0.0.1:1/none',
      channels: ['cf_events'],
      logger,
      onNotification: () => undefined,
    });
    await expect(listener.start()).rejects.toThrow();
    await listener.stop();
  });

  it('rejects an invalid channel name before connecting', () => {
    for (const channel of ['Bad', 'a-b', '1abc', 'x; DROP TABLE y', '', 'cf events']) {
      expect(() =>
        createPgListener({ url: td.url, channels: [channel], logger, onNotification: () => undefined }),
      ).toThrow(/Invalid channel name/);
    }
  });

  it('does not crash the process when the notification handler throws', async () => {
    const { listener } = await listen({
      onNotification: () => {
        throw new Error('handler bug');
      },
    });
    try {
      await db.withTransaction((tx) => recordDomainEvent(tx, event()));
      await delay(200);
      await db.withTransaction((tx) => recordDomainEvent(tx, event())); // still alive
    } finally {
      await listener.stop();
    }
  });
});
