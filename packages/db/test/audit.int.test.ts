import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { appendAudit, createDb } from '../src/index.js';
import { sanitizeAuditMetadata } from '../src/writers/audit.js';
import { createTestDatabase } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 2 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const org = await db.global.organizations.create({ slug: 'audit-org', name: 'Audit' });

async function lastAudit(action: string) {
  return td.db.auditEvent.findFirstOrThrow({ where: { action } });
}

describe('appendAudit', () => {
  it('stores actor, target, outcome and request id', async () => {
    const actorId = newId();
    const targetId = newId();
    const requestId = newId();
    await appendAudit(db, {
      organizationId: org.id,
      actor: { type: 'api_key', id: actorId },
      action: 'api_key.created',
      target: { kind: 'api_key', id: targetId },
      outcome: 'success',
      requestId,
      metadata: { name: 'ci' },
    });
    expect(await lastAudit('api_key.created')).toMatchObject({
      organizationId: org.id,
      actorType: 'api_key',
      actorId,
      targetKind: 'api_key',
      targetId,
      outcome: 'success',
      requestId,
      metadata: { name: 'ci' },
    });
  });

  it('accepts a missing organization, target and metadata (pre-tenant events)', async () => {
    await appendAudit(db, {
      organizationId: null,
      actor: { type: 'system', id: null },
      action: 'auth.dev_login',
      outcome: 'denied',
    });
    expect(await lastAudit('auth.dev_login')).toMatchObject({
      organizationId: null,
      actorId: null,
      targetKind: null,
      targetId: null,
      requestId: null,
      metadata: {},
    });
  });

  it('writes through a transaction handle and disappears when it rolls back', async () => {
    await expect(
      db.withTransaction(async (tx) => {
        await appendAudit(tx, {
          organizationId: org.id,
          actor: { type: 'system', id: null },
          action: 'test.rolled_back',
          outcome: 'failure',
        });
        throw new Error('undo');
      }),
    ).rejects.toThrow('undo');
    expect(await td.db.auditEvent.count({ where: { action: 'test.rolled_back' } })).toBe(0);
  });

  it('sanitizes strings and drops secret-looking keys at every depth', async () => {
    await appendAudit(db, {
      organizationId: org.id,
      actor: { type: 'user', id: newId() },
      action: 'test.sanitized',
      outcome: 'success',
      metadata: {
        comment: 'sent Bearer abc.def.ghi to the server',
        url: 'postgresql://admin:hunter2@db.internal/app',
        line: 'retry with token=abc123 now',
        password: 'hunter2',
        apiToken: 'abc',
        clientSecret: 'abc',
        Value: 'abc',
        secretValue: 'abc',
        valueFrom: 'abc',
        keep: 'plain text',
        count: 3,
        nested: { Password: 'x', fine: true, deeper: [{ secretKey: 'x', ok: 1 }, 'Bearer zzz'] },
      },
    });
    const { metadata } = await lastAudit('test.sanitized');
    expect(metadata).toEqual({
      comment: 'sent Bearer [REDACTED] to the server',
      url: 'postgresql://[REDACTED]@db.internal/app',
      line: 'retry with token=[REDACTED] now',
      keep: 'plain text',
      count: 3,
      nested: { fine: true, deeper: [{ ok: 1 }, 'Bearer [REDACTED]'] },
    });
    expect(JSON.stringify(metadata)).not.toMatch(/hunter2|abc123|abc\.def/);
  });
});

describe('audit rows are append-only', () => {
  it('rejects an update with the trigger error and keeps the row unchanged', async () => {
    await appendAudit(db, {
      organizationId: org.id,
      actor: { type: 'system', id: null },
      action: 'test.immutable',
      outcome: 'success',
    });
    const row = await lastAudit('test.immutable');
    await expect(
      db.raw.query('UPDATE audit_events SET action = $1 WHERE id = $2::uuid RETURNING id', [
        'test.tampered',
        row.id,
      ]),
    ).rejects.toThrow(/append-only/);
    expect((await lastAudit('test.immutable')).id).toBe(row.id);
    expect(await td.db.auditEvent.count({ where: { action: 'test.tampered' } })).toBe(0);
  });
});

describe('sanitizeAuditMetadata', () => {
  it('converts values JSON cannot hold and drops the rest', () => {
    expect(
      sanitizeAuditMetadata({
        big: 12n,
        when: new Date('2027-01-01T00:00:00Z'),
        nan: Number.NaN,
        undef: undefined,
        fn: () => 1,
        nothing: null,
        list: [1, undefined, 'x'],
      }),
    ).toEqual({
      big: '12',
      when: '2027-01-01T00:00:00.000Z',
      nan: null,
      nothing: null,
      list: [1, null, 'x'],
    });
  });

  it('stops at a maximum depth instead of following deep or circular data', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const result = JSON.stringify(sanitizeAuditMetadata(circular));
    expect(result).toContain('[truncated]');
    expect(result.length).toBeLessThan(500);
  });

  it('keeps ordinary keys that only look similar', () => {
    expect(sanitizeAuditMetadata({ secure: 1, tokenizer: 2, passwd: 3 })).toEqual({ secure: 1, passwd: 3 });
  });
});
