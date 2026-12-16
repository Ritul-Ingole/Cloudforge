import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { NIL_ORG_ID, createDb } from '../src/index.js';
import { createTestDatabase } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 8 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const orgA = await db.global.organizations.create({ slug: 'idem-a', name: 'A' });
const orgB = await db.global.organizations.create({ slug: 'idem-b', name: 'B' });
const expiresAt = new Date('2027-01-06T10:00:00.000Z');
const input = (key: string, fingerprint = 'f'.repeat(64)) => ({
  principalKey: 'user:u1',
  key,
  method: 'POST',
  path: '/v1/x',
  fingerprint,
  expiresAt,
});

describe('idempotency.begin', () => {
  it('creates an in_progress record, and returns the existing one for the same scope and key', async () => {
    const first = await db.forOrg(orgA.id).idempotency.begin(input('k1'));
    expect(first.created).toBe(true);
    expect(first.record).toMatchObject({ status: 'in_progress', key: 'k1', organizationId: orgA.id });
    const second = await db.forOrg(orgA.id).idempotency.begin(input('k1', 'e'.repeat(64)));
    expect(second.created).toBe(false);
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.fingerprint).toBe('f'.repeat(64));
  });

  it('scopes records by organization, principal and key', async () => {
    const a = await db.forOrg(orgA.id).idempotency.begin(input('same'));
    const b = await db.forOrg(orgB.id).idempotency.begin(input('same'));
    const nil = await db.forOrg(NIL_ORG_ID).idempotency.begin(input('same'));
    const other = await db.forOrg(orgA.id).idempotency.begin({ ...input('same'), principalKey: 'user:u2' });
    expect([a.created, b.created, nil.created, other.created]).toEqual([true, true, true, true]);
    expect(nil.record.organizationId).toBe(NIL_ORG_ID);
  });

  it('lets exactly one of many simultaneous inserts create the record', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => db.forOrg(orgA.id).idempotency.begin(input('race'))),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.record.id)).size).toBe(1);
  });
});

describe('idempotency.complete, remove and deleteIfExpired', () => {
  it('completes an in_progress record once', async () => {
    const { record } = await db.forOrg(orgA.id).idempotency.begin(input('done'));
    const body = { headers: { Location: '/x' }, body: { ok: true } };
    expect(await db.forOrg(orgA.id).idempotency.complete(record.id, 201, body)).toBe(true);
    expect(await db.forOrg(orgA.id).idempotency.complete(record.id, 500, { headers: {}, body: null })).toBe(
      false,
    );
    const again = await db.forOrg(orgA.id).idempotency.begin(input('done'));
    expect(again.record).toMatchObject({ status: 'completed', responseStatus: 201, responseBody: body });
  });

  it('removes a record, and only from its own organization', async () => {
    const { record } = await db.forOrg(orgA.id).idempotency.begin(input('gone'));
    expect(await db.forOrg(orgB.id).idempotency.remove(record.id)).toBe(false);
    expect(await db.forOrg(orgA.id).idempotency.remove(record.id)).toBe(true);
    expect((await db.forOrg(orgA.id).idempotency.begin(input('gone'))).created).toBe(true);
  });

  it('deletes a record only when it has expired', async () => {
    const { record } = await db.forOrg(orgA.id).idempotency.begin(input('old'));
    expect(
      await db.forOrg(orgA.id).idempotency.deleteIfExpired(record.id, new Date(expiresAt.getTime() - 1)),
    ).toBe(false);
    expect(await db.forOrg(orgA.id).idempotency.deleteIfExpired(record.id, expiresAt)).toBe(true);
    expect(await db.forOrg(orgA.id).idempotency.deleteIfExpired(newId(), expiresAt)).toBe(false);
  });
});

const org = await db.global.organizations.create({ slug: 'audit-page', name: 'P' });
const other = await db.global.organizations.create({ slug: 'audit-page-2', name: 'P2' });
const sameMs = new Date('2027-01-05T10:00:00.123Z');
const make = (organizationId: string, occurredAt: Date, action = 'test.event') => ({
  id: newId(),
  organizationId,
  actorType: 'system' as const,
  action,
  outcome: 'success' as const,
  occurredAt,
});
// 30 rows share one millisecond; 6 rows are older; 2 belong to another organization.
await td.db.auditEvent.createMany({
  data: [
    ...Array.from({ length: 30 }, () => make(org.id, sameMs)),
    ...Array.from({ length: 6 }, (_, i) => make(org.id, new Date(sameMs.getTime() - (i + 1) * 1000))),
    make(other.id, sameMs),
    make(other.id, new Date(sameMs.getTime() + 5000)),
  ],
});

describe('audit.listPage', () => {
  it('walks rows that share one timestamp without skipping or repeating any', async () => {
    const expected = (
      await td.db.auditEvent.findMany({
        where: { organizationId: org.id },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      })
    ).map((r) => r.id);
    expect(expected).toHaveLength(36);
    const seen: string[] = [];
    let after: { occurredAt: Date; id: string } | null = null;
    for (;;) {
      const rows = await db.forOrg(org.id).audit.listPage({}, { after, take: 7 });
      seen.push(...rows.map((r) => r.id));
      const last = rows.at(-1);
      if (rows.length < 7 || last === undefined) break;
      after = { occurredAt: last.occurredAt, id: last.id };
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(36);
  });

  it('applies the filters and never returns another organization', async () => {
    const rows = await db
      .forOrg(org.id)
      .audit.listPage({ from: new Date(sameMs.getTime() - 2000), to: sameMs }, { after: null, take: 50 });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.organizationId === org.id)).toBe(true);
    expect(
      await db.forOrg(org.id).audit.listPage({ action: 'nothing.here' }, { after: null, take: 5 }),
    ).toEqual([]);
  });
});
