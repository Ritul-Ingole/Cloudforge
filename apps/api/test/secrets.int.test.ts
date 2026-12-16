import { ErrorEnvelopeSchema, SecretDtoSchema } from '@cloudforge/contracts';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import { setupOrg } from './helpers/people.js';

const h = await createHarness();
afterAll(async () => {
  await h.close();
});
const t = await setupOrg(h, 'secrets');
const base = `/v1/orgs/${t.org.id}/secrets`;
const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const q = h.deps.db.raw.query.bind(h.deps.db.raw);

const PLAIN = 'PLAINTEXT-s3cr3t-value-0042';
const put = (who: { agent: { call: typeof t.owner.agent.call } }, name: string, value: unknown) =>
  who.agent.call('put', `${base}/${name}`, { value });

async function insertPlan(status: string, document: unknown): Promise<void> {
  const org = t.org.id;
  const tag = Math.random().toString(36).slice(2, 10);
  const one = async (sql: string, params: unknown[]): Promise<string> => {
    const rows = await q<{ id: string }>(sql, params);
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('insert returned no row');
    return id;
  };
  const repo = await one(
    `INSERT INTO repositories (id, organization_id, provider, provider_repo_id, full_name, default_branch, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, 'local_fixture', $2, $2, 'main', now()) RETURNING id`,
    [org, `fx-${tag}`],
  );
  const project = await one(
    `INSERT INTO projects (id, organization_id, repository_id, name, slug, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'p', $3, now()) RETURNING id`,
    [org, repo, `proj-${tag}`],
  );
  const spec = await one(
    `INSERT INTO environment_specs (id, organization_id, project_id, name, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'main', now()) RETURNING id`,
    [org, project],
  );
  const revision = await one(
    `INSERT INTO spec_revisions (id, organization_id, spec_id, revision, source, content_yaml, normalized, spec_digest, schema_version)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 1, 'manual', 'x', '{}'::jsonb, repeat('a', 64), '1')
     RETURNING id`,
    [org, spec],
  );
  const target = await one(
    `INSERT INTO deployment_targets (id, organization_id, name, kind, config, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2, 'simulated', '{}'::jsonb, now()) RETURNING id`,
    [org, `t-${tag}`],
  );
  const env = await one(
    `INSERT INTO environments (id, organization_id, project_id, target_id, spec_id, name, name_key, ref_type, ref_name, ttl_hours, expires_at, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'dev', $5, 'branch', 'main', 24, now() + interval '1 day', now())
     RETURNING id`,
    [org, project, target, spec, `dev-${tag}`],
  );
  await q(
    `INSERT INTO plans (id, organization_id, environment_id, spec_revision_id, action, status, commit_sha, planning_profile,
       compiler_version, catalog_version, policy_version, pricing_version, document, cost_status, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, 'create', $4::"PlanStatus", repeat('a', 40), 'minimal-cost',
       '1', '1', '1', '1', $5::jsonb, 'exact', now())`,
    [org, env, revision, status, JSON.stringify(document)],
  );
}

describe('PUT /secrets/{name}', () => {
  it('stores the value sealed and returns only name and timestamps', async () => {
    const res = await put(t.owner, 'db-password', PLAIN);
    expect(res.status).toBe(200);
    expect(Object.keys(SecretDtoSchema.parse(res.body)).sort()).toEqual(['createdAt', 'name', 'updatedAt']);
    expect(JSON.stringify(res.body)).not.toContain(PLAIN);
  });

  it('writes ciphertext only: no column of the row contains the plaintext', async () => {
    await put(t.admin, 'api-token', PLAIN).expect(200);
    const rows = await q<{ scope_key: string; ciphertext: Buffer; key_version: number; whole: string }>(
      `SELECT scope_key, ciphertext, key_version, s::text AS whole FROM secrets s
       WHERE organization_id = $1::uuid AND name = 'api-token'`,
      [t.org.id],
    );
    const row = rows[0];
    expect(row?.scope_key).toBe('org');
    expect(row?.key_version).toBe(h.deps.config.secrets.encryptionKeyVersion);
    expect(Buffer.from(row?.ciphertext ?? []).includes(Buffer.from(PLAIN))).toBe(false);
    expect(row?.whole).not.toContain(PLAIN);
    expect(row?.whole).not.toContain(Buffer.from(PLAIN).toString('hex'));
  });

  it('updates in place on a second PUT and keeps createdAt', async () => {
    const first = SecretDtoSchema.parse((await put(t.owner, 'rotating', 'one')).body);
    h.clock.set(new Date(h.clock.now().getTime() + 1000));
    const second = SecretDtoSchema.parse((await put(t.owner, 'rotating', 'two')).body);
    expect(second.createdAt).toBe(first.createdAt);
    const count = await q<{ n: string }>(
      `SELECT count(*)::text AS n FROM secrets WHERE organization_id = $1::uuid AND name = 'rotating'`,
      [t.org.id],
    );
    expect(count[0]?.n).toBe('1');
  });

  it('rejects names outside the pattern with 400', async () => {
    for (const name of ['Bad', 'a', '1abc', 'a_b', `a${'b'.repeat(63)}`]) {
      const res = await put(t.owner, name, 'v');
      expect(res.status, name).toBe(400);
    }
  });

  it('does not echo the value in validation errors (empty value, 4097 characters, wrong type)', async () => {
    const long = `MARKER-LONG-${'z'.repeat(4097 - 12)}`;
    expect(long).toHaveLength(4097);
    for (const value of ['', long, 12345]) {
      const res = await put(t.owner, 'too-big', value);
      expect(res.status).toBe(400);
      expect(res.text).not.toContain('MARKER-LONG');
      expect(res.text).not.toContain('zzzzzzzz');
    }
    const exact = await put(t.owner, 'max-size', 'y'.repeat(4096));
    expect(exact.status).toBe(200);
  });

  it('rejects unknown fields in the body', async () => {
    const res = await t.owner.agent.call('put', `${base}/extra-field`, { value: 'v', note: 'x' });
    expect(res.status).toBe(400);
  });

  it('returns 403 for developer and viewer, 403 SCOPE_INSUFFICIENT for an API key, 404 for a stranger', async () => {
    for (const who of [t.developer, t.viewer]) expect((await put(who, 'nope-one', 'v')).status).toBe(403);
    const key = await t.apiKeySecret();
    const res = await request(h.app)
      .put(`${base}/nope-one`)
      .set('Authorization', `Bearer ${key}`)
      .send({ value: 'v' });
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('SCOPE_INSUFFICIENT');
    expect((await put(t.stranger, 'nope-one', 'v')).status).toBe(404);
    const names = await q<{ name: string }>(`SELECT name FROM secrets WHERE name = 'nope-one'`, []);
    expect(names).toHaveLength(0);
  });
});

describe('GET /secrets', () => {
  it('lists names without any value, for owner and admin', async () => {
    await put(t.owner, 'listed-one', PLAIN).expect(200);
    for (const who of [t.owner, t.admin]) {
      const res = await who.agent.call('get', base);
      expect(res.status).toBe(200);
      const list = (res.body as unknown[]).map((x) => SecretDtoSchema.parse(x));
      expect(list.map((s) => s.name)).toContain('listed-one');
      expect(res.text).not.toContain(PLAIN);
      expect(res.text).not.toMatch(/ciphertext|value/);
    }
  });

  it('returns 403 for developer and viewer, and for an API key', async () => {
    for (const who of [t.developer, t.viewer]) expect((await who.agent.call('get', base)).status).toBe(403);
    const key = await t.apiKeySecret();
    const res = await request(h.app).get(base).set('Authorization', `Bearer ${key}`);
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('SCOPE_INSUFFICIENT');
  });

  it('never lists, deletes or overwrites a secret of another scope', async () => {
    const envScope = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
    const sealed = new Uint8Array(Buffer.from('env-scoped-ciphertext'));
    await h.deps.db
      .forOrg(t.org.id)
      .secrets.upsert({ scopeKey: envScope, name: 'generated-db', ciphertext: sealed, keyVersion: 1 });
    const listed = await t.owner.agent.call('get', base);
    expect((listed.body as { name: string }[]).map((s) => s.name)).not.toContain('generated-db');
    const del = await t.owner.agent.call('delete', `${base}/generated-db`);
    expect(del.status).toBe(404);
    await put(t.owner, 'generated-db', PLAIN).expect(200);
    const rows = await q<{ scope_key: string; ciphertext: Buffer }>(
      `SELECT scope_key, ciphertext FROM secrets WHERE organization_id = $1::uuid AND name = 'generated-db' ORDER BY scope_key`,
      [t.org.id],
    );
    expect(rows.map((r) => r.scope_key)).toEqual([envScope, 'org']);
    expect(Buffer.from(rows[0]?.ciphertext ?? []).toString()).toBe('env-scoped-ciphertext');
  });
});

describe('DELETE /secrets/{name}', () => {
  it('deletes an unreferenced secret with 204 and 404 afterwards', async () => {
    await put(t.owner, 'to-delete', 'v').expect(200);
    expect((await t.admin.agent.call('delete', `${base}/to-delete`)).status).toBe(204);
    expect((await t.admin.agent.call('delete', `${base}/to-delete`)).status).toBe(404);
  });

  it('returns 403 for developer, viewer and API key, and keeps the row', async () => {
    await put(t.owner, 'protected-one', 'v').expect(200);
    for (const who of [t.developer, t.viewer]) {
      expect((await who.agent.call('delete', `${base}/protected-one`)).status).toBe(403);
    }
    const key = await t.apiKeySecret();
    const res = await request(h.app).delete(`${base}/protected-one`).set('Authorization', `Bearer ${key}`);
    expect(res.status).toBe(403);
    expect((await t.owner.agent.call('get', base)).text).toContain('protected-one');
  });

  it('returns 409 CONFLICT while a non-terminal plan references the secret', async () => {
    await put(t.owner, 'in-use', 'v').expect(200);
    await insertPlan('awaiting_approval', { secrets: ['org:in-use'] });
    const res = await t.owner.agent.call('delete', `${base}/in-use`);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('CONFLICT');
    expect((await t.owner.agent.call('get', base)).text).toContain('in-use');
  });

  it('deletes the secret when only a terminal plan references it', async () => {
    await put(t.owner, 'was-used', 'v').expect(200);
    await insertPlan('applied', { secrets: ['org:was-used'] });
    expect((await t.owner.agent.call('delete', `${base}/was-used`)).status).toBe(204);
  });

  it('does not treat a longer name as a reference (org:in-use-2 is not org:in-use)', async () => {
    await put(t.owner, 'near-miss', 'v').expect(200);
    await insertPlan('approved', { secrets: ['org:near-miss-2'] });
    expect((await t.owner.agent.call('delete', `${base}/near-miss`)).status).toBe(204);
  });
});

describe('secret values stay out of logs and audit', () => {
  it('has no plaintext in logs, audit rows or any secrets column, and audits the name only', async () => {
    const value = 'LEAKCHECK-9f8e7d6c5b4a';
    await put(t.owner, 'leak-check', value).expect(200);
    await put(t.owner, 'leak-check', `${value}-rotated`).expect(200);
    await put(t.owner, 'leak-check', '').expect(400);
    await t.owner.agent.call('delete', `${base}/leak-check`).expect(204);
    expect(h.logLines.join('\n')).not.toContain('LEAKCHECK');
    const audits = await q<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM audit_events WHERE organization_id = $1::uuid`,
      [t.org.id],
    );
    expect(JSON.stringify(audits)).not.toContain('LEAKCHECK');
    const written = await t.audit('secret.written');
    expect(written.map((r) => r.metadata)).toContainEqual({ name: 'leak-check' });
    expect((await t.audit('secret.deleted')).map((r) => r.metadata)).toContainEqual({ name: 'leak-check' });
    const dump = await q<{ whole: string }>(`SELECT s::text AS whole FROM secrets s`, []);
    expect(dump.map((r) => r.whole).join('\n')).not.toContain('LEAKCHECK');
  });
});
