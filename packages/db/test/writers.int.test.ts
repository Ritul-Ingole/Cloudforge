import { OperationExecuteMessageSchema } from '@cloudforge/contracts';
import { delay, isAppError, newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import {
  OUTBOX_TOPIC_OPERATIONS,
  appendAudit,
  createDb,
  enqueueOutbox,
  recordDomainEvent,
} from '../src/index.js';
import { createTestDatabase, expectNoSideEffects } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 2 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const org = await db.global.organizations.create({ slug: 'writers-org', name: 'Writers' });
const WATCHED = ['domain_events', 'outbox_messages', 'audit_events'];

function validEvent(
  overrides: Partial<Parameters<typeof recordDomainEvent>[1]> = {},
): Parameters<typeof recordDomainEvent>[1] {
  const repositoryId = newId();
  return {
    organizationId: org.id,
    type: 'repository.disconnected',
    subject: { kind: 'repository', id: repositoryId },
    data: { repositoryId },
    ...overrides,
  };
}

async function writeAll(
  tx: Parameters<Parameters<typeof db.withTransaction>[0]>[0],
): Promise<{ eventId: string; operationId: string }> {
  const operationId = newId();
  const event = await recordDomainEvent(tx, validEvent());
  await enqueueOutbox(tx, { organizationId: org.id, operationId, correlationId: newId() });
  await appendAudit(tx, {
    organizationId: org.id,
    actor: { type: 'system', id: null },
    action: 'test.written',
    outcome: 'success',
  });
  return { eventId: event.id, operationId };
}

describe('event, outbox and audit in one transaction', () => {
  it('commits all three together', async () => {
    const before = await td.db.domainEvent.count();
    const { eventId, operationId } = await db.withTransaction(writeAll);

    expect(await td.db.domainEvent.count()).toBe(before + 1);
    expect(await td.db.domainEvent.findUnique({ where: { id: eventId } })).toMatchObject({
      organizationId: org.id,
      type: 'repository.disconnected',
      schemaVersion: 1,
      environmentId: null,
    });
    const outbox = await td.db.outboxMessage.findMany({ where: { organizationId: org.id } });
    expect(outbox.map((row) => (row.payload as { operationId: string }).operationId)).toContain(operationId);
    expect(await td.db.auditEvent.count({ where: { action: 'test.written' } })).toBe(1);
  });

  it('rolls all three back when the transaction throws', async () => {
    await expectNoSideEffects(td.db, WATCHED, async () => {
      await expect(
        db.withTransaction(async (tx) => {
          await writeAll(tx);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
    });
  });

  it('rolls earlier writes back when a later event has invalid data', async () => {
    await expectNoSideEffects(td.db, WATCHED, async () => {
      await expect(
        db.withTransaction(async (tx) => {
          await writeAll(tx);
          await recordDomainEvent(tx, validEvent({ data: { repositoryId: 'not-a-uuid' } }));
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL' });
    });
  });

  it('rolls everything back when the transaction times out', async () => {
    await expectNoSideEffects(td.db, WATCHED, async () => {
      await expect(
        db.withTransaction(
          async (tx) => {
            await writeAll(tx);
            await delay(600);
            await appendAudit(tx, {
              organizationId: org.id,
              actor: { type: 'system', id: null },
              action: 'test.late',
              outcome: 'success',
            });
          },
          { timeoutMs: 150 },
        ),
      ).rejects.toThrow();
    });
  });

  it('keeps tenant repositories on the same transaction', async () => {
    await expectNoSideEffects(td.db, ['memberships', 'users'], async () => {
      await expect(
        db.withTransaction(async (tx) => {
          const user = await tx.global.users.create({ email: 'tx@acme.test', displayName: 'Tx' });
          await tx.forOrg(org.id).memberships.create({ userId: user.id, role: 'viewer' });
          throw new Error('undo');
        }),
      ).rejects.toThrow('undo');
    });
    expect(await db.global.users.findByEmail('tx@acme.test')).toBeNull();
  });
});

describe('recordDomainEvent', () => {
  it('returns the id and a growing sequence number and stores optional fields', async () => {
    const environmentId = newId();
    const correlationId = newId();
    const causationId = newId();
    const [first, second] = await db.withTransaction(async (tx) => [
      await recordDomainEvent(tx, validEvent({ environmentId, correlationId, causationId })),
      await recordDomainEvent(tx, validEvent()),
    ]);
    expect(typeof first.seq).toBe('bigint');
    expect(second.seq > first.seq).toBe(true);
    expect(await td.db.domainEvent.findUnique({ where: { id: first.id } })).toMatchObject({
      environmentId,
      correlationId,
      causationId,
    });
  });

  it('rejects data that does not match the event schema, including extra fields', async () => {
    const repositoryId = newId();
    await expectNoSideEffects(td.db, WATCHED, async () => {
      for (const data of [{}, { repositoryId: 'x' }, { repositoryId, extra: true }, null]) {
        await expect(
          db.withTransaction((tx) => recordDomainEvent(tx, validEvent({ data }))),
        ).rejects.toMatchObject({
          code: 'INTERNAL',
        });
      }
    });
  });

  it('rejects an unknown event type with INTERNAL', async () => {
    const error = await db
      .withTransaction((tx) => recordDomainEvent(tx, validEvent({ type: 'nope.nothing' as never })))
      .catch((e: unknown) => e);
    expect(isAppError(error) && error.code === 'INTERNAL').toBe(true);
  });
});

describe('enqueueOutbox', () => {
  it('writes the exact operation.execute message to the operations topic', async () => {
    const operationId = newId();
    const correlationId = newId();
    await db.withTransaction((tx) =>
      enqueueOutbox(tx, { organizationId: org.id, operationId, correlationId }),
    );

    const row = await td.db.outboxMessage.findFirstOrThrow({
      where: { payload: { path: ['operationId'], equals: operationId } },
    });
    expect(row).toMatchObject({
      organizationId: org.id,
      topic: OUTBOX_TOPIC_OPERATIONS,
      messageType: 'operation.execute',
      publishedAt: null,
      publishAttempts: 0,
    });
    expect(OUTBOX_TOPIC_OPERATIONS).toBe('operations');
    expect(row.payload).toEqual({
      messageType: 'operation.execute',
      schemaVersion: 1,
      operationId,
      organizationId: org.id,
      correlationId,
    });
    expect(OperationExecuteMessageSchema.safeParse(row.payload).success).toBe(true);
  });

  it('honours availableAt and rejects ids that are not UUIDs', async () => {
    const availableAt = new Date('2030-01-01T00:00:00Z');
    const operationId = newId();
    await db.withTransaction((tx) =>
      enqueueOutbox(tx, { organizationId: org.id, operationId, correlationId: newId(), availableAt }),
    );
    const row = await td.db.outboxMessage.findFirstOrThrow({
      where: { payload: { path: ['operationId'], equals: operationId } },
    });
    expect(row.availableAt.toISOString()).toBe('2030-01-01T00:00:00.000Z');

    await expectNoSideEffects(td.db, WATCHED, async () => {
      await expect(
        db.withTransaction((tx) =>
          enqueueOutbox(tx, { organizationId: org.id, operationId: 'nope', correlationId: newId() }),
        ),
      ).rejects.toMatchObject({ code: 'INTERNAL' });
    });
  });
});
