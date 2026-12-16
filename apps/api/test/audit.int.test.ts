import { AuditEventDtoSchema, ErrorEnvelopeSchema, encodeCursor } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { expectNoSideEffects } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import type { Agent } from './helpers/harness.js';

const h = await createHarness();
afterAll(async () => {
  await h.close();
});

type Person = { id: string; agent: Agent };
async function person(name: string): Promise<Person> {
  const email = `${name}@audit.test`;
  const id = await h.createUser(email, name);
  return { id, agent: await h.login(email) };
}

const owner = await person('owner');
const admin = await person('admin');
const developer = await person('developer');
const viewer = await person('viewer');
const stranger = await person('stranger');

const org = await h.seedOrg('audit-org', [
  { userId: owner.id, role: 'owner' },
  { userId: admin.id, role: 'admin' },
  { userId: developer.id, role: 'developer' },
  { userId: viewer.id, role: 'viewer' },
]);
const otherOrg = await h.seedOrg('audit-other', [{ userId: stranger.id, role: 'owner' }]);
const base = `/v1/orgs/${org.id}/audit-events`;

// 45 rows: 36 share one millisecond (5 groups of equal timestamps would be too tidy, so 3 groups),
// the rest are spread out. Rows of another organization use the same timestamps.
const T0 = new Date('2027-01-05T10:00:00.123Z');
const stamp = (offsetMs: number) => new Date(T0.getTime() + offsetMs);
function row(organizationId: string, occurredAt: Date, extra: Record<string, unknown> = {}) {
  return {
    id: newId(),
    organizationId,
    actorType: 'user' as const,
    actorId: owner.id,
    action: 'test.event',
    outcome: 'success' as const,
    occurredAt,
    ...extra,
  };
}
const seeded = [
  ...Array.from({ length: 20 }, () => row(org.id, stamp(0))),
  ...Array.from({ length: 10 }, () =>
    row(org.id, stamp(-1000), { actorId: admin.id, action: 'other.event' }),
  ),
  ...Array.from({ length: 6 }, () => row(org.id, stamp(-2000))),
  ...Array.from({ length: 9 }, (_, i) => row(org.id, stamp(-(3000 + i * 1000)))),
];
await h.td.db.auditEvent.createMany({ data: seeded });
await h.td.db.auditEvent.createMany({
  data: [row(otherOrg.id, stamp(0)), row(otherOrg.id, stamp(-1000)), row(otherOrg.id, stamp(5000))],
});

function errorOf(res: Response) {
  return ErrorEnvelopeSchema.parse(res.body).error;
}

type Page = { items: { id: string; occurredAt: string }[]; nextCursor: string | null };
async function getPage(query: Record<string, string | number> = {}, who = owner): Promise<Page> {
  const res = await who.agent.call('get', base).query(query);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Page;
}

async function expectedOrder(extra: Record<string, unknown> = {}): Promise<string[]> {
  const rows = await h.td.db.auditEvent.findMany({
    where: { organizationId: org.id, ...extra },
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
  });
  return rows.map((r) => r.id);
}

describe('T-API-05 pagination', () => {
  it('T-API-05 walks 45 rows in 3 pages of 20, 20 and 5 with no duplicates and a stable order', async () => {
    const expected = await expectedOrder();
    expect(expected).toHaveLength(45);
    const pages: Page[] = [];
    let cursor: string | null = null;
    do {
      const page: Page = await getPage({ limit: 20, ...(cursor === null ? {} : { cursor }) });
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(pages.map((p) => p.items.length)).toEqual([20, 20, 5]);
    const ids = pages.flatMap((p) => p.items.map((i) => i.id));
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(45);
    expect(pages.at(-1)?.nextCursor).toBeNull();
  });

  it('T-API-05 never skips or repeats rows that share one millisecond (20 rows with one timestamp, pages of 7)', async () => {
    const expected = await expectedOrder();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Page = await getPage({ limit: 7, ...(cursor === null ? {} : { cursor }) });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(expected);
    const sameStamp = seeded.filter((r) => r.occurredAt.getTime() === T0.getTime()).map((r) => r.id);
    expect(sameStamp).toHaveLength(20);
    expect(sameStamp.every((id) => seen.includes(id))).toBe(true);
  });

  it('T-API-05 uses 20 as the default limit and accepts limits from 1 to 100', async () => {
    expect((await getPage()).items).toHaveLength(20);
    expect((await getPage({ limit: 1 })).items).toHaveLength(1);
    const all = await getPage({ limit: 100 });
    expect(all.items).toHaveLength(45);
    expect(all.nextCursor).toBeNull();
  });

  it.each([['0'], ['101'], ['-1'], ['abc'], ['1.5']])('T-API-05 rejects limit=%s', async (limit) => {
    const res = await owner.agent.call('get', base).query({ limit });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });

  it('T-API-05 keeps the pages stable when newer rows arrive between requests', async () => {
    const expected = await expectedOrder();
    const first = await getPage({ limit: 20 });
    await h.td.db.auditEvent.createMany({
      data: Array.from({ length: 3 }, () => row(org.id, stamp(60_000), { action: 'late.event' })),
    });
    const second = await getPage({ limit: 20, cursor: first.nextCursor ?? '' });
    expect([...first.items, ...second.items].map((i) => i.id)).toEqual(expected.slice(0, 40));
    await h.td.db.auditEvent.deleteMany({ where: { action: 'late.event' } });
  });

  const id = newId();
  const tampered: [string, string][] = [
    ['text that is not a cursor', 'not-a-cursor!'],
    ['base64url that is not JSON', Buffer.from('nope').toString('base64url')],
    [
      'an extra key',
      Buffer.from(JSON.stringify({ k: stamp(0).toISOString(), id, x: 1 })).toString('base64url'),
    ],
    ['a key that is not a date', encodeCursor('yesterday', id)],
    ['a numeric key', encodeCursor(12345, id)],
    ['a date without milliseconds', encodeCursor('2027-01-05T10:00:00Z', id)],
    ['an id that is not a UUID', encodeCursor(stamp(0).toISOString(), 'abc')],
    ['more than 512 characters', 'A'.repeat(513)],
  ];
  it.each(tampered)('T-API-05 answers 400 VALIDATION_FAILED for a cursor with %s', async (_name, cursor) => {
    const res = await owner.agent.call('get', base).query({ cursor });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });

  it('T-API-05 treats a repeated cursor parameter as invalid', async () => {
    const res = await owner.agent.call('get', `${base}?cursor=a&cursor=b`);
    expect(res.status).toBe(400);
  });

  it('T-API-05 lets a well-formed edited cursor only move the start, within the same organization and filters', async () => {
    const expected = await expectedOrder();
    const moved = encodeCursor(stamp(-2500).toISOString(), 'ffffffff-ffff-7fff-bfff-ffffffffffff');
    const page = await getPage({ limit: 100, cursor: moved });
    const stamps = page.items.map((i) => Date.parse(i.occurredAt));
    expect(stamps.every((t) => t <= stamp(-2500).getTime())).toBe(true);
    expect(page.items.every((i) => expected.includes(i.id))).toBe(true);
  });
});

describe('audit filters and shape', () => {
  it('filters by action and by actor', async () => {
    const byAction = await getPage({ action: 'other.event', limit: 100 });
    expect(byAction.items).toHaveLength(10);
    const byActor = await getPage({ actorId: admin.id, limit: 100 });
    expect(byActor.items.map((i) => i.id).sort()).toEqual(byAction.items.map((i) => i.id).sort());
    expect((await getPage({ action: 'nothing.here' })).items).toEqual([]);
  });

  it('includes from and excludes to', async () => {
    const range = await getPage({
      from: stamp(-2000).toISOString(),
      to: stamp(0).toISOString(),
      limit: 100,
    });
    expect(range.items).toHaveLength(16);
    expect(range.items.every((i) => Date.parse(i.occurredAt) >= stamp(-2000).getTime())).toBe(true);
    expect(range.items.every((i) => Date.parse(i.occurredAt) < stamp(0).getTime())).toBe(true);
  });

  it('combines filters with paging', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Page = await getPage({
        action: 'test.event',
        limit: 8,
        ...(cursor === null ? {} : { cursor }),
      });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(await expectedOrder({ action: 'test.event' }));
    expect(seen).toHaveLength(35);
  });

  it.each([
    ['actorId', 'not-a-uuid'],
    ['from', 'yesterday'],
    ['from', '2027-01-05'],
    ['to', '2027-13-01T00:00:00.000Z'],
    ['action', ''],
    ['sort', 'occurredAt'],
    ['sort', '-id'],
    ['sort', '+occurredAt'],
    ['unknown', '1'],
  ])('rejects %s=%j with 400', async (name, value) => {
    const res = await owner.agent.call('get', base).query({ [name]: value });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });

  it('accepts sort=-occurredAt, the only sort', async () => {
    const res = await owner.agent.call('get', base).query({ sort: '-occurredAt', limit: 3 });
    expect(res.status).toBe(200);
  });

  it('returns AuditEventDto items that match API.md and never another organization', async () => {
    const res = await owner.agent.call('get', base).query({ limit: 100 });
    const body = res.body as { items: unknown[] };
    const items = body.items.map((i) => AuditEventDtoSchema.parse(i));
    expect(items).toHaveLength(45);
    expect(items[0]).toMatchObject({
      actor: { kind: 'user', id: owner.id, displayName: 'owner' },
      action: 'test.event',
      target: null,
      outcome: 'success',
      requestId: null,
      metadata: {},
    });
    const adminRow = items.find((i) => i.actor.id === admin.id);
    expect(adminRow?.actor.displayName).toBe('admin');
    expect(items.map((i) => i.id)).not.toContain(seeded.at(0)?.organizationId);
    const foreign = await h.td.db.auditEvent.findMany({ where: { organizationId: otherOrg.id } });
    for (const f of foreign) expect(items.map((i) => i.id)).not.toContain(f.id);
  });

  it('names system, API key and target details', async () => {
    const keyRes = await owner.agent.call('post', `/v1/orgs/${org.id}/api-keys`, {
      name: 'audit key',
      scopes: ['read'],
    });
    const apiKey = (keyRes.body as { apiKey: { id: string } }).apiKey;
    await h.td.db.auditEvent.createMany({
      data: [
        row(org.id, stamp(120_000), {
          actorType: 'api_key',
          actorId: apiKey.id,
          action: 'zz.key',
          targetKind: 'thing',
          targetId: apiKey.id,
          requestId: newId(),
          metadata: { a: 1 },
        }),
        row(org.id, stamp(121_000), { actorType: 'system', actorId: null, action: 'zz.system' }),
        row(org.id, stamp(122_000), { actorType: 'github', actorId: null, action: 'zz.github' }),
      ],
    });
    const items = (await getPage({ limit: 3 })).items as unknown as ReturnType<
      typeof AuditEventDtoSchema.parse
    >[];
    const parsed = items.map((i) => AuditEventDtoSchema.parse(i));
    expect(parsed.map((i) => i.action)).toEqual(['zz.github', 'zz.system', 'zz.key']);
    expect(parsed[0]?.actor).toEqual({ kind: 'system', id: null, displayName: 'GitHub' });
    expect(parsed[1]?.actor).toEqual({ kind: 'system', id: null, displayName: 'system' });
    expect(parsed[2]).toMatchObject({
      actor: { kind: 'api_key', id: apiKey.id, displayName: 'audit key' },
      target: { kind: 'thing', id: apiKey.id },
      metadata: { a: 1 },
    });
    expect(parsed[2]?.requestId).not.toBeNull();
    await h.td.db.auditEvent.deleteMany({ where: { action: { startsWith: 'zz.' } } });
  });

  it('lists the audit rows that real requests create', async () => {
    await owner.agent.call('post', `/v1/orgs/${org.id}/invitations`, { role: 'viewer' });
    const page = await getPage({ action: 'invitation.created' });
    expect(page.items.length).toBeGreaterThan(0);
  });
});

describe('audit access', () => {
  it('lets owners and admins read', async () => {
    expect((await owner.agent.call('get', base)).status).toBe(200);
    expect((await admin.agent.call('get', base)).status).toBe(200);
  });

  it('refuses developers and viewers with 403 and writes no authz.denied row for the read', async () => {
    const before = await h.td.db.auditEvent.count({ where: { action: 'authz.denied' } });
    for (const who of [developer, viewer]) {
      const res = await who.agent.call('get', base);
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('FORBIDDEN');
    }
    expect(await h.td.db.auditEvent.count({ where: { action: 'authz.denied' } })).toBe(before);
  });

  it('refuses API keys: no scope grants audit.read', async () => {
    const created = await owner.agent.call('post', `/v1/orgs/${org.id}/api-keys`, {
      name: 'all',
      scopes: ['read', 'environments:write', 'plans:approve-local', 'webhooks:manage'],
    });
    const secret = (created.body as { secret: string }).secret;
    const res = await request(h.app).get(base).set('Authorization', `Bearer ${secret}`);
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('SCOPE_INSUFFICIENT');
  });

  it('answers 404 to a member of another organization, and 401 to nobody', async () => {
    await expectNoSideEffects(h.td.db, ['audit_events'], async () => {
      const foreign = await stranger.agent.call('get', base);
      expect(foreign.status).toBe(404);
      expect((await request(h.app).get(base)).status).toBe(401);
    });
  });
});
