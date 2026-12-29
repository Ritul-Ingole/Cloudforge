import { newId } from '@cloudforge/core';
import { createDb, createSecretBox } from '@cloudforge/db';
import { createTestDatabase, seedEnvironment, seedGithubOrg } from '@cloudforge/test-utils';
import { afterAll, describe, expect, it } from 'vitest';
import { createSecretMaterializer } from '../src/services/secret-materializer.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 4 });
const box = createSecretBox(Buffer.alloc(32, 9), 1);
const materializer = createSecretMaterializer({ db, box, keyVersion: 1 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

async function setup() {
  const org = await seedGithubOrg(td.db);
  const env = await seedEnvironment(td.db, org, { refType: 'branch', refName: 'main', status: 'pending' });
  return { organizationId: org.organizationId, environmentId: env.id };
}

describe('secret materializer', () => {
  it('decrypts org secrets and returns them by secretKey', async () => {
    const s = await setup();
    await db.forOrg(s.organizationId).secrets.upsert({
      scopeKey: 'org',
      name: 'stripe-key',
      ciphertext: new Uint8Array(box.seal('sk_test_123')),
      keyVersion: 1,
    });
    const out = await materializer.materialize({
      ...s,
      targetKind: 'simulated',
      refs: [{ secretKey: 'org:stripe-key', kind: 'org', name: 'stripe-key' }],
    });
    expect(out).toEqual({ kind: 'values', values: { 'org:stripe-key': 'sk_test_123' } });
  });

  it('creates a generated secret once per environment and returns the same value on a retry', async () => {
    const s = await setup();
    const refs = [{ secretKey: 'gen:db', kind: 'generated' as const, name: 'pg-db-password' }];
    const first = await materializer.materialize({ ...s, targetKind: 'simulated', refs });
    const second = await materializer.materialize({ ...s, targetKind: 'simulated', refs });
    expect(first).toEqual(second);
    const value = first.kind === 'values' ? first.values['gen:db'] : undefined;
    expect(value).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const rows = await td.db.secret.findMany({
      where: { organizationId: s.organizationId, scopeKey: s.environmentId },
    });
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0]?.ciphertext ?? []).toString('utf8')).not.toContain(value ?? 'x');
    const other = await setup();
    const third = await materializer.materialize({ ...other, targetKind: 'simulated', refs });
    expect(third).not.toEqual(first);
  });

  it('refuses a missing org secret and never reads another organization', async () => {
    const a = await setup();
    const b = await setup();
    await db.forOrg(a.organizationId).secrets.upsert({
      scopeKey: 'org',
      name: 'shared-name',
      ciphertext: new Uint8Array(box.seal('a-value')),
      keyVersion: 1,
    });
    await expect(
      materializer.materialize({
        ...b,
        targetKind: 'simulated',
        refs: [{ secretKey: 'org:shared-name', kind: 'org', name: 'shared-name' }],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns values for aws targets too: the aws adapter writes them to SSM (CF-084)', async () => {
    const organizationId = newId();
    const environmentId = newId();
    const out = await materializer.materialize({
      organizationId,
      environmentId,
      targetKind: 'aws',
      refs: [],
    });
    expect(out).toEqual({ kind: 'values', values: {} });
  });
});
