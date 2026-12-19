import { newId } from '@cloudforge/core';
import { RETENTION_CURSOR, RETENTION_RULES, runRetention } from '@cloudforge/db';
import { factories } from '@cloudforge/test-utils';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { SCHEDULED_JOBS } from '../src/scheduler/registry.js';
import { createScheduler } from '../src/scheduler/runner.js';
import { createHarness } from './helpers.js';

const h = await createHarness();
afterAll(() => h.close());
const db = h.td.db;

const DAY = 86_400_000;
const NOW = new Date('2027-06-15T12:00:00Z');
const ago = (days: number, extraMs = 0) => new Date(NOW.getTime() - days * DAY - extraMs);

beforeEach(async () => {
  h.clock.set(NOW);
  await db.eventCursor.deleteMany();
});

const org = await h.seedOperation({ type: 'prepare', status: 'succeeded' });
const orgId = org.organizationId;
const user = await factories.user(db);

const idem = (expiresAt: Date) =>
  db.idempotencyRecord.create({
    data: {
      id: newId(),
      organizationId: orgId,
      principalKey: 'user:test',
      key: newId(),
      method: 'POST',
      path: '/v1/test',
      fingerprint: 'f'.repeat(64),
      status: 'completed',
      expiresAt,
    },
  });
const logLine = (ts: Date, seq: number) =>
  db.operationLogLine.create({
    data: {
      organizationId: orgId,
      operationId: org.operationId,
      attemptNumber: 1,
      seq,
      ts,
      level: 'info',
      message: 'x',
    },
  });
const domainEvent = async (occurredAt: Date) =>
  (
    await db.domainEvent.create({
      data: {
        id: newId(),
        organizationId: orgId,
        type: 'repository.disconnected',
        subjectKind: 'repository',
        subjectId: newId(),
        occurredAt,
        data: {},
      },
    })
  ).seq;
const session = (o: { idle: Date; absolute: Date; revoked?: Date }) =>
  db.session.create({
    data: {
      id: newId(),
      userId: user.id,
      tokenHash: newId().replaceAll('-', '').padEnd(64, '0'),
      lastSeenAt: NOW,
      idleExpiresAt: o.idle,
      absoluteExpiresAt: o.absolute,
      revokedAt: o.revoked ?? null,
    },
  });
const delivery = (receivedAt: Date) =>
  db.inboundWebhookDelivery.create({
    data: {
      id: newId(),
      provider: 'github',
      deliveryId: newId(),
      event: 'push',
      status: 'processed',
      payloadDigest: 'a'.repeat(64),
      receivedAt,
    },
  });
const aiRequest = (createdAt: Date) =>
  db.aiRequest.create({
    data: {
      id: newId(),
      organizationId: orgId,
      feature: 'architect',
      provider: 'mock',
      promptTemplateVersion: 'v1',
      status: 'succeeded',
      createdAt,
    },
  });
const outbox = (o: { createdAt?: Date; publishedAt: Date | null }) =>
  db.outboxMessage.create({
    data: {
      id: newId(),
      organizationId: orgId,
      topic: 'operations',
      messageType: 'operation.execute',
      payload: { operationId: newId() },
      publishedAt: o.publishedAt,
    },
  });

const exists = async (table: string, idColumn: string, id: string | bigint): Promise<boolean> => {
  const rows = await db.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${idColumn} = $1::${typeof id === 'bigint' ? 'bigint' : 'uuid'}`,
    id,
  );
  return (rows[0]?.n ?? 0) > 0;
};

describe('retention rules', () => {
  it('the table lists each rule once, deletes AI proposals and diagnoses before AI requests, and never lists audit or operations', () => {
    const tables = RETENTION_RULES.map((r) => r.table);
    expect(new Set(tables).size).toBe(tables.length);
    expect(tables.indexOf('ai_proposals')).toBeLessThan(tables.indexOf('ai_requests'));
    expect(tables.indexOf('ai_diagnoses')).toBeLessThan(tables.indexOf('ai_requests'));
    for (const forbidden of ['audit_events', 'operations', 'artifacts'])
      expect(tables).not.toContain(forbidden);
  });

  it('retention deletes only rows past their limit', async () => {
    const oldIdem = await idem(ago(0, 60_000));
    const freshIdem = await idem(new Date(NOW.getTime() + 3600_000));
    const oldLog = await logLine(ago(15), 1);
    const freshLog = await logLine(ago(13), 2);
    const oldEvent = await domainEvent(ago(31));
    const freshEvent = await domainEvent(ago(29));
    const expiredSession = await session({ idle: ago(2), absolute: ago(1, -3600_000) });
    const recentlyExpired = await session({ idle: ago(0, 12 * 3600_000), absolute: ago(0, -3600_000) });
    const revokedLongAgo = await session({ idle: ago(-5), absolute: ago(-5), revoked: ago(2) });
    const active = await session({ idle: ago(-1), absolute: ago(-5) });
    const oldDelivery = await delivery(ago(31));
    const freshDelivery = await delivery(ago(29));
    const oldAi = await aiRequest(ago(91));
    const freshAi = await aiRequest(ago(89));
    const oldPublished = await outbox({ publishedAt: ago(8) });
    const freshPublished = await outbox({ publishedAt: ago(6) });
    const unpublished = await outbox({ publishedAt: null });
    await db.$executeRaw`UPDATE outbox_messages SET created_at = ${ago(40)}::timestamptz WHERE id = ${unpublished.id}::uuid`;

    const result = await runRetention(h.db, { now: NOW, daily: true });
    expect(result.completed).toBe(true);

    expect(await exists('idempotency_records', 'id', oldIdem.id)).toBe(false);
    expect(await exists('idempotency_records', 'id', freshIdem.id)).toBe(true);
    expect(await db.operationLogLine.count({ where: { id: oldLog.id } })).toBe(0);
    expect(await db.operationLogLine.count({ where: { id: freshLog.id } })).toBe(1);
    expect(await exists('domain_events', 'seq', oldEvent)).toBe(false);
    expect(await exists('domain_events', 'seq', freshEvent)).toBe(true);
    expect(await db.session.count({ where: { id: expiredSession.id } })).toBe(0);
    expect(await db.session.count({ where: { id: revokedLongAgo.id } })).toBe(0);
    expect(await db.session.count({ where: { id: { in: [recentlyExpired.id, active.id] } } })).toBe(2);
    expect(await db.inboundWebhookDelivery.count({ where: { id: oldDelivery.id } })).toBe(0);
    expect(await db.inboundWebhookDelivery.count({ where: { id: freshDelivery.id } })).toBe(1);
    expect(await db.aiRequest.count({ where: { id: oldAi.id } })).toBe(0);
    expect(await db.aiRequest.count({ where: { id: freshAi.id } })).toBe(1);
    expect(await db.outboxMessage.count({ where: { id: oldPublished.id } })).toBe(0);
    expect(await db.outboxMessage.count({ where: { id: { in: [freshPublished.id, unpublished.id] } } })).toBe(
      2,
    );
  });

  it('never deletes audit events or operations, however old, and keeps resources of live environments', async () => {
    const auditId = newId();
    await db.auditEvent.create({
      data: {
        id: auditId,
        organizationId: orgId,
        actorType: 'system',
        action: 'plan.created',
        outcome: 'success',
        occurredAt: ago(800),
      },
    });
    await db.$executeRaw`UPDATE operations SET created_at = ${ago(800)}::timestamptz, finished_at = ${ago(800)}::timestamptz WHERE id = ${org.operationId}::uuid`;
    const before = await db.operation.count();
    await runRetention(h.db, { now: new Date(NOW.getTime() + 400 * DAY), daily: true });
    expect(await db.auditEvent.count({ where: { id: auditId } })).toBe(1);
    expect(await db.operation.count()).toBe(before);
    expect(await db.environment.count({ where: { id: org.environmentId } })).toBe(1);
  });

  it('keeps AI requests that a proposal or diagnosis still refers to, and deletes expired proposals first', async () => {
    const referenced = await aiRequest(ago(95));
    const project = await db.project.findFirstOrThrow({ where: { organizationId: orgId } });
    const proposalId = newId();
    await db.aiProposal.create({
      data: {
        id: proposalId,
        organizationId: orgId,
        projectId: project.id,
        aiRequestId: referenced.id,
        promptSha256: 'b'.repeat(64),
        status: 'valid',
        proposal: {},
        validation: {},
        createdAt: ago(1),
        expiresAt: new Date(NOW.getTime() + DAY),
      },
    });
    await runRetention(h.db, { now: NOW, daily: true });
    expect(await db.aiRequest.count({ where: { id: referenced.id } })).toBe(1);
    // Once the proposal expired it goes first, then the old request in the same run.
    await runRetention(h.db, { now: new Date(NOW.getTime() + 2 * DAY), daily: true });
    expect(await db.aiProposal.count({ where: { id: proposalId } })).toBe(0);
    expect(await db.aiRequest.count({ where: { id: referenced.id } })).toBe(0);
  });

  it('domain events: only those at or below every other cursor go, and the retention cursor is ignored', async () => {
    const e1 = await domainEvent(ago(40));
    const e2 = await domainEvent(ago(40));
    const e3 = await domainEvent(ago(40));
    await db.eventCursor.create({ data: { name: 'dispatcher', lastSeq: e2 } });
    await db.eventCursor.create({ data: { name: 'sse', lastSeq: e3 } });
    await db.eventCursor.create({ data: { name: RETENTION_CURSOR, lastSeq: 0n } });
    await runRetention(h.db, { now: NOW, daily: true });
    expect(await exists('domain_events', 'seq', e1)).toBe(false);
    expect(await exists('domain_events', 'seq', e2)).toBe(false);
    expect(await exists('domain_events', 'seq', e3)).toBe(true);
    await db.eventCursor.update({ where: { name: 'dispatcher' }, data: { lastSeq: e3 } });
    await runRetention(h.db, { now: NOW, daily: true });
    expect(await exists('domain_events', 'seq', e3)).toBe(false);
  });

  it('with no other cursor old events go by age alone', async () => {
    const old = await domainEvent(ago(35));
    await runRetention(h.db, { now: NOW, daily: true });
    expect(await exists('domain_events', 'seq', old)).toBe(false);
  });

  it('deletes in batches of the given size and counts the statements', async () => {
    for (let i = 0; i < 5; i += 1) await idem(ago(1));
    const result = await runRetention(h.db, { now: NOW, daily: false, batchSize: 2 });
    expect(result.deleted['idempotency_records']).toBe(5);
    expect(result.statements).toBe(3); // 2, 2, 1
    for (let i = 0; i < 4; i += 1) await idem(ago(1));
    const exact = await runRetention(h.db, { now: NOW, daily: false, batchSize: 2 });
    expect(exact.deleted['idempotency_records']).toBe(4);
    expect(exact.statements).toBe(3); // 2, 2, then an empty batch
  });

  it('the default batch is 1000 rows per statement', async () => {
    await db.$executeRaw`INSERT INTO idempotency_records (id, organization_id, principal_key, key, method, path, fingerprint, status, expires_at)
      SELECT gen_random_uuid(), ${orgId}::uuid, 'user:bulk', 'k' || g, 'POST', '/x', repeat('f', 64), 'completed', ${ago(1)}::timestamptz
        FROM generate_series(1, 2500) g`;
    const result = await runRetention(h.db, { now: NOW, daily: false });
    expect(result.deleted['idempotency_records']).toBe(2500);
    expect(result.statements).toBe(3); // 1000, 1000, 500
  });

  it('hourly runs delete only idempotency records; daily rules wait', async () => {
    const oldIdem = await idem(ago(1));
    const oldLog = await logLine(ago(30), 10);
    const result = await runRetention(h.db, { now: NOW, daily: false });
    expect(Object.keys(result.deleted)).toEqual(['idempotency_records']);
    expect(await exists('idempotency_records', 'id', oldIdem.id)).toBe(false);
    expect(await db.operationLogLine.count({ where: { id: oldLog.id } })).toBe(1);
  });

  it('stops between batches when the signal is aborted and reports that it did not complete', async () => {
    for (let i = 0; i < 3; i += 1) await idem(ago(1));
    const controller = new AbortController();
    controller.abort();
    const result = await runRetention(h.db, {
      now: NOW,
      daily: true,
      batchSize: 1,
      signal: controller.signal,
    });
    expect(result).toMatchObject({ completed: false, statements: 0 });
    expect(await db.idempotencyRecord.count({ where: { expiresAt: { lt: NOW } } })).toBe(3);
    await runRetention(h.db, { now: NOW, daily: false }); // clean up
  });
});

describe('the retention job', () => {
  const job = () => createScheduler({ ...h.deps, workerId: 'w-retention' }, SCHEDULED_JOBS);

  it('runs the daily set once, records the run with the injected clock, and runs it again after 24 hours', async () => {
    h.clock.set(new Date('2027-06-15T10:00:00Z'));
    const first = await job().runJobNow('retention');
    expect(first['daily']).toBe(1);
    const cursor = await db.eventCursor.findUniqueOrThrow({ where: { name: RETENTION_CURSOR } });
    expect(cursor.updatedAt.toISOString()).toBe('2027-06-15T10:00:00.000Z');

    h.clock.set(new Date('2027-06-15T14:00:00Z'));
    expect((await job().runJobNow('retention'))['daily']).toBe(0); // the hourly wake only purges idempotency
    h.clock.set(new Date('2027-06-16T03:30:00Z'));
    expect((await job().runJobNow('retention'))['daily']).toBe(1);
    const next = await db.eventCursor.findUniqueOrThrow({ where: { name: RETENTION_CURSOR } });
    expect(next.updatedAt.toISOString()).toBe('2027-06-16T03:30:00.000Z');
  });

  it('does not record the run when the daily set did not complete', async () => {
    h.clock.set(new Date('2027-06-17T10:00:00Z'));
    const sched = createScheduler(
      {
        ...h.deps,
        workerId: 'w-ret-fail',
        db: { ...h.db, raw: { query: () => Promise.reject(new Error('db down')) } },
      },
      SCHEDULED_JOBS,
    );
    await expect(sched.runJobNow('retention')).rejects.toThrow('db down');
    expect(await db.eventCursor.count({ where: { name: RETENTION_CURSOR } })).toBe(0);
  });
});
