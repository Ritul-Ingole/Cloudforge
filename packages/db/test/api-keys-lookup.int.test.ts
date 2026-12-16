import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/index.js';
import { createTestDatabase } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 2 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const org = await db.global.organizations.create({ slug: 'keys-org', name: 'Keys' });
const user = await db.global.users.create({ displayName: 'k', email: 'k@keys.test' });
const key = await db.forOrg(org.id).apiKeys.create({
  name: 'ci',
  keyId: 'AB12CD34EF56',
  secretHash: 'a'.repeat(64),
  scopes: ['read'],
  createdByUserId: user.id,
});

describe('apiKeysLookup.findByKeyId', () => {
  it('returns the fields needed to verify the key and nothing else', async () => {
    expect(await db.global.apiKeysLookup.findByKeyId('AB12CD34EF56')).toEqual({
      id: key.id,
      organizationId: org.id,
      secretHash: 'a'.repeat(64),
      scopes: ['read'],
      expiresAt: null,
      revokedAt: null,
    });
  });

  it('returns null for an unknown key ID', async () => {
    expect(await db.global.apiKeysLookup.findByKeyId('ZZZZZZZZZZZZ')).toBeNull();
  });
});

describe('apiKeys.touchLastUsedIfStale', () => {
  const t0 = new Date('2027-01-05T10:00:00.000Z');
  const minute = 60_000;
  const touch = (at: Date) =>
    db.forOrg(org.id).apiKeys.touchLastUsedIfStale(key.id, at, new Date(at.getTime() - minute));
  const lastUsed = async () => (await db.forOrg(org.id).apiKeys.get(key.id))?.lastUsedAt ?? null;

  it('sets lastUsedAt when it is empty', async () => {
    expect(await lastUsed()).toBeNull();
    expect(await touch(t0)).toBe(true);
    expect(await lastUsed()).toEqual(t0);
  });

  it('does not update within a minute and updates after it, using the given times', async () => {
    expect(await touch(new Date(t0.getTime() + 59_999))).toBe(false);
    expect(await lastUsed()).toEqual(t0);
    const later = new Date(t0.getTime() + minute + 1);
    expect(await touch(later)).toBe(true);
    expect(await lastUsed()).toEqual(later);
  });

  it('never touches a key of another organization', async () => {
    const other = await db.global.organizations.create({ slug: 'keys-other', name: 'Other' });
    const updated = await db
      .forOrg(other.id)
      .apiKeys.touchLastUsedIfStale(
        key.id,
        new Date('2030-01-01T00:00:00.000Z'),
        new Date('2030-01-01T00:00:00.000Z'),
      );
    expect(updated).toBe(false);
  });
});
