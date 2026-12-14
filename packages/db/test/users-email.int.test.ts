import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/index.js';
import { createTestDatabase } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 2 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

describe('users.findByEmailInsensitive', () => {
  it('matches regardless of case', async () => {
    const user = await db.global.users.create({ email: 'Alice@Acme.test', displayName: 'Alice' });
    expect((await db.global.users.findByEmailInsensitive('alice@acme.TEST'))?.id).toBe(user.id);
    expect(await db.global.users.findByEmail('alice@acme.test')).toBeNull();
  });

  it('returns null when nothing matches', async () => {
    expect(await db.global.users.findByEmailInsensitive('nobody@acme.test')).toBeNull();
  });

  it('returns the oldest user when several emails differ only by case', async () => {
    const first = await db.global.users.create({ email: 'dup@acme.test', displayName: 'First' });
    await db.global.users.create({ email: 'DUP@acme.test', displayName: 'Second' });
    expect((await db.global.users.findByEmailInsensitive('Dup@Acme.Test'))?.id).toBe(first.id);
  });
});
