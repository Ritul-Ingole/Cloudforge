import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { appendAudit, createDb } from '../src/index.js';
import { createTestDatabase, expectNoSideEffects } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 2 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const hash = (char: string): string => char.repeat(64);
const at = (iso: string): Date => new Date(iso);
const soon = at('2027-06-01T00:00:00Z');

// Two organizations with the same names and slugs of children, plus an empty third one.
const orgA = await db.global.organizations.create({ slug: 'org-a', name: 'Org A' });
const orgB = await db.global.organizations.create({ slug: 'org-b', name: 'Org B' });
const orgC = await db.global.organizations.create({ slug: 'org-c', name: 'Org C' });
const userA = await db.global.users.create({ email: 'a@acme.test', displayName: 'A' });
const userB = await db.global.users.create({ email: 'b@globex.test', displayName: 'B' });
const A = db.forOrg(orgA.id);
const B = db.forOrg(orgB.id);
const C = db.forOrg(orgC.id);

await A.memberships.create({ userId: userA.id, role: 'owner' });
await B.memberships.create({ userId: userB.id, role: 'owner' });
const invA = await A.invitations.create({
  role: 'developer',
  tokenHash: hash('a'),
  createdByUserId: userA.id,
  expiresAt: soon,
});
const invB = await B.invitations.create({
  role: 'developer',
  tokenHash: hash('b'),
  createdByUserId: userB.id,
  expiresAt: soon,
});
const keyA = await A.apiKeys.create({
  name: 'ci',
  keyId: 'KEYAAAAAAAAA',
  secretHash: hash('1'),
  scopes: ['read'],
  createdByUserId: userA.id,
});
const keyB = await B.apiKeys.create({
  name: 'ci',
  keyId: 'KEYBBBBBBBBB',
  secretHash: hash('2'),
  scopes: ['read'],
  createdByUserId: userB.id,
});
await A.orgPolicies.create(DEFAULT_ORG_POLICY, userA.id);
await B.orgPolicies.create(DEFAULT_ORG_POLICY, userB.id);
const targetA = await A.targets.create({ name: 'sim', kind: 'simulated', config: { owner: 'a' } });
const targetB = await B.targets.create({ name: 'sim', kind: 'simulated', config: { owner: 'b' } });
const targetBOnly = await B.targets.create({ name: 'local', kind: 'local_docker', config: {} });
await A.secrets.upsert({
  scopeKey: 'org',
  name: 'db-password',
  ciphertext: new Uint8Array([1, 1, 1]),
  keyVersion: 1,
});
await B.secrets.upsert({
  scopeKey: 'org',
  name: 'db-password',
  ciphertext: new Uint8Array([2, 2, 2]),
  keyVersion: 1,
});
await B.secrets.upsert({ scopeKey: 'org', name: 'b-only', ciphertext: new Uint8Array([3]), keyVersion: 1 });
await appendAudit(db, {
  organizationId: orgA.id,
  actor: { type: 'user', id: userA.id },
  action: 'test.a',
  outcome: 'success',
});
await appendAudit(db, {
  organizationId: orgB.id,
  actor: { type: 'user', id: userB.id },
  action: 'test.b',
  outcome: 'success',
});

const TABLES = [
  'memberships',
  'invitations',
  'api_keys',
  'org_policies',
  'audit_events',
  'deployment_targets',
  'secrets',
];

describe('T-SEC-04 tenant repositories never return another organization rows', () => {
  it('T-SEC-04 memberships: reads and list stay in the organization', async () => {
    expect(await A.memberships.get(userB.id)).toBeNull();
    expect((await A.memberships.get(userA.id))?.organizationId).toBe(orgA.id);
    expect((await A.memberships.listByOrg()).map((m) => m.userId)).toEqual([userA.id]);
    expect(await C.memberships.listByOrg()).toEqual([]);
  });

  it('T-SEC-04 invitations: reads and list stay in the organization', async () => {
    expect(await A.invitations.get(invB.id)).toBeNull();
    expect(await A.invitations.findByTokenHash(hash('b'))).toBeNull();
    expect((await A.invitations.get(invA.id))?.id).toBe(invA.id);
    expect((await A.invitations.findByTokenHash(hash('a')))?.id).toBe(invA.id);
    expect((await A.invitations.listByOrg()).map((i) => i.id)).toEqual([invA.id]);
  });

  it('T-SEC-04 api keys: reads and list stay in the organization', async () => {
    expect(await A.apiKeys.get(keyB.id)).toBeNull();
    expect((await A.apiKeys.get(keyA.id))?.keyId).toBe('KEYAAAAAAAAA');
    expect((await A.apiKeys.list()).map((k) => k.id)).toEqual([keyA.id]);
  });

  it('T-SEC-04 org policies: each organization sees only its own row', async () => {
    expect((await A.orgPolicies.get())?.organizationId).toBe(orgA.id);
    expect((await B.orgPolicies.get())?.organizationId).toBe(orgB.id);
    expect(await C.orgPolicies.get()).toBeNull();
  });

  it('T-SEC-04 targets: the same name resolves per organization and ids do not cross', async () => {
    expect(await A.targets.get(targetB.id)).toBeNull();
    expect((await A.targets.getByName('sim'))?.id).toBe(targetA.id);
    expect((await B.targets.getByName('sim'))?.id).toBe(targetB.id);
    expect(await A.targets.getByName('local')).toBeNull();
    expect((await A.targets.list()).map((t) => t.id)).toEqual([targetA.id]);
    expect((await B.targets.list()).map((t) => t.name)).toEqual(['local', 'sim']);
  });

  it('T-SEC-04 secrets: the same name resolves per organization and list never leaks', async () => {
    expect(Buffer.from((await A.secrets.get('org', 'db-password'))?.ciphertext ?? []).toString('hex')).toBe(
      '010101',
    );
    expect(Buffer.from((await B.secrets.get('org', 'db-password'))?.ciphertext ?? []).toString('hex')).toBe(
      '020202',
    );
    expect(await A.secrets.get('org', 'b-only')).toBeNull();
    expect(await A.secrets.listNames('org')).toEqual(['db-password']);
    expect(await B.secrets.listNames('org')).toEqual(['b-only', 'db-password']);
    expect(await C.secrets.listNames('org')).toEqual([]);
  });

  it('T-SEC-04 audit: list stays in the organization and filters work', async () => {
    expect((await A.audit.list()).map((e) => e.action)).toEqual(['test.a']);
    expect((await B.audit.list({ action: 'test.b' })).map((e) => e.organizationId)).toEqual([orgB.id]);
    expect(await A.audit.list({ action: 'test.b' })).toEqual([]);
    expect(await C.audit.list()).toEqual([]);
  });
});

describe('T-SEC-04 updates and deletes through another organization affect 0 rows', () => {
  it('T-SEC-04 writes with organization A on organization B ids change nothing', async () => {
    await expectNoSideEffects(td.db, TABLES, async () => {
      expect(await A.memberships.updateRole(userB.id, 'viewer')).toBeNull();
      expect(await A.memberships.remove(userB.id)).toBe(false);
      expect(await A.invitations.markAccepted(invB.id, userA.id, soon)).toBeNull();
      expect(await A.invitations.revoke(invB.id, soon)).toBe(false);
      expect(await A.apiKeys.revoke(keyB.id, soon)).toBe(false);
      expect(await A.apiKeys.touchLastUsed(keyB.id, soon)).toBe(false);
      expect(await A.targets.update(targetB.id, { enabled: false })).toBeNull();
      expect(await A.targets.update(targetBOnly.id, { enabled: false })).toBeNull();
      expect(await A.secrets.delete('org', 'b-only')).toBe(false);
      expect(await C.orgPolicies.update(DEFAULT_ORG_POLICY, 1)).toBeNull();
    });

    expect((await B.memberships.get(userB.id))?.role).toBe('owner');
    expect(await B.invitations.get(invB.id)).toMatchObject({ acceptedAt: null, revokedAt: null });
    expect(await B.apiKeys.get(keyB.id)).toMatchObject({ revokedAt: null, lastUsedAt: null });
    expect(await B.targets.get(targetB.id)).toMatchObject({ enabled: true });
    expect(await B.targets.get(targetBOnly.id)).toMatchObject({ enabled: true });
    expect((await B.orgPolicies.get())?.version).toBe(1);
  });

  it('T-SEC-04 the same writes work inside the owning organization', async () => {
    expect((await B.memberships.updateRole(userB.id, 'admin'))?.role).toBe('admin');
    expect(await B.invitations.markAccepted(invB.id, userB.id, soon)).toMatchObject({
      acceptedByUserId: userB.id,
    });
    expect(await B.invitations.markAccepted(invB.id, userB.id, soon)).toBeNull();
    expect(await B.invitations.revoke(invB.id, soon)).toBe(false);
    expect(await B.apiKeys.touchLastUsed(keyB.id, soon)).toBe(true);
    expect(await B.apiKeys.revoke(keyB.id, soon)).toBe(true);
    expect(await B.apiKeys.revoke(keyB.id, soon)).toBe(false);
    expect((await B.targets.update(targetB.id, { enabled: false }))?.enabled).toBe(false);
    expect(await B.secrets.delete('org', 'b-only')).toBe(true);
    expect(await B.secrets.delete('org', 'b-only')).toBe(false);
    expect(await B.memberships.remove(userB.id)).toBe(true);
    expect(await B.memberships.get(userB.id)).toBeNull();
  });

  it('T-SEC-04 an upsert in one organization never touches the same secret name in another', async () => {
    await A.secrets.upsert({
      scopeKey: 'org',
      name: 'db-password',
      ciphertext: new Uint8Array([9, 9]),
      keyVersion: 2,
    });
    expect(Buffer.from((await A.secrets.get('org', 'db-password'))?.ciphertext ?? []).toString('hex')).toBe(
      '0909',
    );
    expect((await A.secrets.get('org', 'db-password'))?.keyVersion).toBe(2);
    expect(Buffer.from((await B.secrets.get('org', 'db-password'))?.ciphertext ?? []).toString('hex')).toBe(
      '020202',
    );
    expect((await B.secrets.get('org', 'db-password'))?.keyVersion).toBe(1);
  });
});

describe('org policy updates use the version as a lock', () => {
  it('updates once per version, bumps it, and validates settings', async () => {
    const changed = { ...DEFAULT_ORG_POLICY, maxTtlHours: 24 };
    const updated = await A.orgPolicies.update(changed, 1, userA.id);
    expect(updated).toMatchObject({ version: 2, updatedByUserId: userA.id });
    expect(await A.orgPolicies.update({ ...DEFAULT_ORG_POLICY, maxTtlHours: 12 }, 1)).toBeNull();
    expect((await A.orgPolicies.get())?.settings).toMatchObject({ maxTtlHours: 24 });
    expect((await B.orgPolicies.get())?.settings).toMatchObject({
      maxTtlHours: DEFAULT_ORG_POLICY.maxTtlHours,
    });
    await expect(A.orgPolicies.update({ ...DEFAULT_ORG_POLICY, maxTtlHours: 9999 }, 2)).rejects.toThrow();
    await expect(C.orgPolicies.create({ ...DEFAULT_ORG_POLICY, maxTtlHours: 0 })).rejects.toThrow();
    expect(await C.orgPolicies.get()).toBeNull();
  });
});

describe('audit list filters', () => {
  it('filters by actor and time and limits the result, newest first', async () => {
    for (const [i, day] of ['2027-02-01', '2027-02-02', '2027-02-03'].entries()) {
      await td.db.auditEvent.create({
        data: {
          id: newId(),
          organizationId: orgC.id,
          actorType: 'user',
          actorId: userA.id,
          action: `test.c${String(i)}`,
          outcome: 'success',
          occurredAt: at(`${day}T00:00:00Z`),
        },
      });
    }
    expect((await C.audit.list()).map((e) => e.action)).toEqual(['test.c2', 'test.c1', 'test.c0']);
    expect((await C.audit.list({ limit: 2 })).map((e) => e.action)).toEqual(['test.c2', 'test.c1']);
    expect((await C.audit.list({ actorId: userA.id })).length).toBe(3);
    expect(await C.audit.list({ actorId: userB.id })).toEqual([]);
    expect(
      (await C.audit.list({ from: at('2027-02-02T00:00:00Z'), to: at('2027-02-03T00:00:00Z') })).map(
        (e) => e.action,
      ),
    ).toEqual(['test.c1']);
  });
});

describe('optional fields on create and upsert', () => {
  it('stores an API key expiry and a secret creator when given, and leaves them empty otherwise', async () => {
    const expiring = await A.apiKeys.create({
      name: 'expiring',
      keyId: 'KEYAAAAAAAAB',
      secretHash: hash('3'),
      scopes: ['read'],
      createdByUserId: userA.id,
      expiresAt: soon,
    });
    expect(expiring.expiresAt?.toISOString()).toBe(soon.toISOString());
    expect(keyA.expiresAt).toBeNull();

    await A.secrets.upsert({
      scopeKey: 'org',
      name: 'with-creator',
      ciphertext: new Uint8Array([4]),
      keyVersion: 1,
      createdByUserId: userA.id,
    });
    expect((await A.secrets.get('org', 'with-creator'))?.createdByUserId).toBe(userA.id);
    expect((await A.secrets.get('org', 'db-password'))?.createdByUserId).toBeNull();
  });

  it('creates an org policy without an updater', async () => {
    const created = await C.orgPolicies.create(DEFAULT_ORG_POLICY);
    expect(created).toMatchObject({ organizationId: orgC.id, version: 1, updatedByUserId: null });
    expect(await C.orgPolicies.update({ ...DEFAULT_ORG_POLICY, maxTtlHours: 48 }, 1)).toMatchObject({
      version: 2,
    });
  });
});
