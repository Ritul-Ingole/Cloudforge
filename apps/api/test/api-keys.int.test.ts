import {
  API_KEY_SCOPES,
  ApiKeyDtoSchema,
  CreateApiKeyResponseSchema,
  ErrorEnvelopeSchema,
  OrganizationDtoSchema,
} from '@cloudforge/contracts';
import type { ApiKeyScope } from '@cloudforge/contracts';
import { REDACT_PATHS, hmacSha256Hex } from '@cloudforge/core';
import { expectNoSideEffects } from '@cloudforge/test-utils';
import { pino } from 'pino';
import request from 'supertest';
import type { Response, Test } from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import type { Agent } from './helpers/harness.js';

const h = await createHarness();
afterAll(async () => {
  await h.close();
});

const DAY_MS = 86_400_000;
const NEW_ID = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
const START = h.clock.now();
const TABLES = ['organizations', 'memberships', 'invitations', 'org_policies', 'api_keys'];
const FULL_KEY = /^cfk_[0-9A-HJKMNP-TV-Z]{12}_[A-Za-z0-9_-]{43}$/;
const PEPPER = h.deps.config.secrets.apiKeyPepper;

// Tests that move the clock must not affect later tests (sessions would otherwise expire).
afterEach(() => {
  h.clock.set(START);
});

type Person = { id: string; agent: Agent };
async function person(name: string): Promise<Person> {
  const email = `${name}@keys.test`;
  const id = await h.createUser(email, name);
  return { id, agent: await h.login(email) };
}

const owner = await person('owner');
const admin = await person('admin');
const developer = await person('developer');
const viewer = await person('viewer');
const stranger = await person('stranger');

const org = await h.seedOrg('keys-org', [
  { userId: owner.id, role: 'owner' },
  { userId: admin.id, role: 'admin' },
  { userId: developer.id, role: 'developer' },
  { userId: viewer.id, role: 'viewer' },
]);
const otherOrg = await h.seedOrg('keys-other', [{ userId: stranger.id, role: 'owner' }]);
const base = `/v1/orgs/${org.id}`;

function errorOf(res: Response) {
  return ErrorEnvelopeSchema.parse(res.body).error;
}

async function createKey(
  by: Person,
  scopes: ApiKeyScope[],
  extra: Record<string, unknown> = {},
  orgId = org.id,
) {
  const res = await by.agent.call('post', `/v1/orgs/${orgId}/api-keys`, { name: 'ci', scopes, ...extra });
  if (res.status !== 201) throw new Error(`create key failed: ${String(res.status)}`);
  return CreateApiKeyResponseSchema.parse(res.body);
}

/** A request authenticated only by the bearer key: no cookie, no Origin, no CSRF token. */
function asKey(key: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: unknown): Test {
  const req = request(h.app)[method](path).set('Authorization', `Bearer ${key}`);
  return body === undefined ? req : req.send(body as object);
}

function secretPartOf(fullKey: string): string {
  return fullKey.slice('cfk_'.length + 12 + 1);
}

describe('creating keys', () => {
  it('shows the full key once and stores only the HMAC of the secret', async () => {
    const { apiKey, secret } = await createKey(owner, ['read'], { name: 'build bot' });
    expect(secret).toMatch(FULL_KEY);
    expect(apiKey).toMatchObject({
      name: 'build bot',
      scopes: ['read'],
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    });
    expect(apiKey.keyPrefix).toBe(secret.slice(0, 16));

    const row = await h.td.db.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } });
    expect(row.keyId).toBe(secret.slice(4, 16));
    expect(row.secretHash).toBe(hmacSha256Hex(PEPPER, secretPartOf(secret)));
    expect(row.secretHash).not.toBe(secretPartOf(secret));
    expect(row.createdByUserId).toBe(owner.id);
    const audit = await h.td.db.auditEvent.findFirstOrThrow({
      where: { action: 'api_key.created', targetId: apiKey.id },
    });
    expect(audit).toMatchObject({
      organizationId: org.id,
      actorId: owner.id,
      metadata: { name: 'build bot', scopes: ['read'] },
    });
  });

  it('keeps the secret out of the list, the database, the audit log and the logs', async () => {
    const { apiKey, secret } = await createKey(admin, ['read', 'environments:write']);
    await asKey(secret, 'get', base);
    const list = await owner.agent.call('get', `${base}/api-keys`);
    expect(list.status).toBe(200);
    const items = (list.body as unknown[]).map((k) => ApiKeyDtoSchema.parse(k));
    expect(items.find((k) => k.id === apiKey.id)).toBeDefined();
    expect(Object.keys((list.body as object[])[0] ?? {}).sort()).toEqual([
      'createdAt',
      'expiresAt',
      'id',
      'keyPrefix',
      'lastUsedAt',
      'name',
      'revokedAt',
      'scopes',
    ]);

    const part = secretPartOf(secret);
    const dump = JSON.stringify([
      await h.td.db.apiKey.findMany(),
      await h.td.db.auditEvent.findMany(),
      list.body,
    ]);
    const logs = h.logLines.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    for (const text of [dump, logs]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(part);
    }
    expect(logs.toLowerCase()).not.toContain('bearer');
  });

  it('sets expiresAt from expiresInDays', async () => {
    const { apiKey } = await createKey(owner, ['read'], { expiresInDays: 30 });
    expect(Date.parse(apiKey.expiresAt ?? '') - h.clock.now().getTime()).toBe(30 * DAY_MS);
  });

  it.each([
    ['no scopes', { scopes: [] }],
    ['repeated scopes', { scopes: ['read', 'read'] }],
    ['an unknown scope', { scopes: ['admin'] }],
    ['an empty name', { name: '' }],
    ['expiresInDays 0', { expiresInDays: 0 }],
    ['expiresInDays 366', { expiresInDays: 366 }],
    ['an unknown field', { createdByUserId: owner.id }],
  ])('rejects %s with 400 VALIDATION_FAILED', async (_name, patch) => {
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const res = await owner.agent.call('post', `${base}/api-keys`, {
        name: 'x',
        scopes: ['read'],
        ...patch,
      });
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    });
  });

  it('lets an owner and an admin manage keys; developers and viewers get 403 and nothing changes', async () => {
    expect((await admin.agent.call('get', `${base}/api-keys`)).status).toBe(200);
    for (const who of [developer, viewer]) {
      await expectNoSideEffects(h.td.db, TABLES, async () => {
        const create = await who.agent.call('post', `${base}/api-keys`, { name: 'x', scopes: ['read'] });
        expect(create.status).toBe(403);
        expect((await who.agent.call('get', `${base}/api-keys`)).status).toBe(403);
      });
    }
  });
});

describe('revoking keys', () => {
  it('revokes, audits once, and treats a second revoke as a no-op', async () => {
    const { apiKey, secret } = await createKey(owner, ['read']);
    expect((await asKey(secret, 'get', base)).status).toBe(200);
    expect((await owner.agent.call('delete', `${base}/api-keys/${apiKey.id}`)).status).toBe(204);
    expect((await h.td.db.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } })).revokedAt).not.toBeNull();
    expect((await owner.agent.call('delete', `${base}/api-keys/${apiKey.id}`)).status).toBe(204);
    expect(
      await h.td.db.auditEvent.count({ where: { action: 'api_key.revoked', targetId: apiKey.id } }),
    ).toBe(1);
  });

  it('returns 404 for an unknown or foreign key and 400 for a bad id', async () => {
    const foreign = await createKey(stranger, ['read'], {}, otherOrg.id);
    expect((await owner.agent.call('delete', `${base}/api-keys/${NEW_ID}`)).status).toBe(404);
    expect((await owner.agent.call('delete', `${base}/api-keys/${foreign.apiKey.id}`)).status).toBe(404);
    expect(
      (await h.td.db.apiKey.findUniqueOrThrow({ where: { id: foreign.apiKey.id } })).revokedAt,
    ).toBeNull();
    expect((await owner.agent.call('delete', `${base}/api-keys/nope`)).status).toBe(400);
  });

  it('refuses developers and viewers', async () => {
    const { apiKey } = await createKey(owner, ['read']);
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      expect((await developer.agent.call('delete', `${base}/api-keys/${apiKey.id}`)).status).toBe(403);
      expect((await viewer.agent.call('delete', `${base}/api-keys/${apiKey.id}`)).status).toBe(403);
    });
  });
});

describe('bearer authentication', () => {
  it('lets a read key read the organization (role null) and the member list', async () => {
    const { secret } = await createKey(owner, ['read']);
    const orgRes = await asKey(secret, 'get', base);
    expect(orgRes.status).toBe(200);
    expect(OrganizationDtoSchema.parse(orgRes.body)).toMatchObject({
      id: org.id,
      slug: 'keys-org',
      role: null,
    });
    expect((await asKey(secret, 'get', `${base}/members`)).status).toBe(200);
  });

  it('T-SEC-09 a read key cannot POST: 403 SCOPE_INSUFFICIENT and nothing changes', async () => {
    const { secret } = await createKey(owner, ['read']);
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const res = await asKey(secret, 'post', `${base}/invitations`, { role: 'viewer' });
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('SCOPE_INSUFFICIENT');
    });
  });

  it('T-SEC-09 an environments:write key cannot manage members: SCOPE_INSUFFICIENT and nothing changes', async () => {
    const { secret } = await createKey(owner, ['environments:write']);
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      for (const res of [
        await asKey(secret, 'patch', `${base}/members/${viewer.id}`, { role: 'admin' }),
        await asKey(secret, 'delete', `${base}/members/${viewer.id}`),
        await asKey(secret, 'get', `${base}/members`),
      ]) {
        expect(res.status).toBe(403);
        expect(errorOf(res).code).toBe('SCOPE_INSUFFICIENT');
      }
    });
  });

  it('T-SEC-09 a key with every scope still has no management permission', async () => {
    const { secret } = await createKey(owner, [...API_KEY_SCOPES]);
    const calls: [string, 'get' | 'post' | 'patch' | 'delete', string, unknown?][] = [
      ['create a key', 'post', `${base}/api-keys`, { name: 'x', scopes: ['read'] }],
      ['list keys', 'get', `${base}/api-keys`],
      ['revoke a key', 'delete', `${base}/api-keys/${NEW_ID}`],
      ['change a role', 'patch', `${base}/members/${viewer.id}`, { role: 'admin' }],
      ['remove a member', 'delete', `${base}/members/${viewer.id}`],
      ['invite', 'post', `${base}/invitations`, { role: 'viewer' }],
      ['list invitations', 'get', `${base}/invitations`],
      ['rename the organization', 'patch', base, { name: 'Taken Over' }],
    ];
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      for (const [name, method, path, body] of calls) {
        const res = await asKey(secret, method, path, body);
        expect(res.status, name).toBe(403);
        expect(errorOf(res).code, name).toBe('SCOPE_INSUFFICIENT');
      }
    });
  });

  it('records a sampled authz.denied row with the key as the actor', async () => {
    const { apiKey, secret } = await createKey(owner, ['read']);
    h.clock.advance(61_000);
    await asKey(secret, 'post', `${base}/invitations`, { role: 'viewer' });
    const row = await h.td.db.auditEvent.findFirstOrThrow({
      where: { action: 'authz.denied', actorId: apiKey.id },
    });
    expect(row).toMatchObject({
      actorType: 'api_key',
      organizationId: org.id,
      metadata: { permission: 'invitations.manage' },
    });
  });

  it('T-SEC-03 a key of one organization gets 404 on every route of another, and nothing changes', async () => {
    const { secret } = await createKey(stranger, [...API_KEY_SCOPES], {}, otherOrg.id);
    const calls: [string, 'get' | 'post' | 'patch' | 'delete', string, unknown?][] = [
      ['read the organization', 'get', base],
      ['rename the organization', 'patch', base, { name: 'Stolen' }],
      ['list members', 'get', `${base}/members`],
      ['change a role', 'patch', `${base}/members/${viewer.id}`, { role: 'viewer' }],
      ['list invitations', 'get', `${base}/invitations`],
      ['create an invitation', 'post', `${base}/invitations`, { role: 'viewer' }],
      ['list keys', 'get', `${base}/api-keys`],
      ['create a key', 'post', `${base}/api-keys`, { name: 'x', scopes: ['read'] }],
    ];
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      for (const [name, method, path, body] of calls) {
        const res = await asKey(secret, method, path, body);
        expect(res.status, name).toBe(404);
        expect(errorOf(res), name).toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found.' });
      }
    });
    expect((await asKey(secret, 'get', `/v1/orgs/${otherOrg.id}`)).status).toBe(200);
  });

  it('T-SEC-03 a key gets 404 for an organization that does not exist', async () => {
    const { secret } = await createKey(owner, ['read']);
    expect((await asKey(secret, 'get', `/v1/orgs/${NEW_ID}`)).status).toBe(404);
  });

  it('T-SEC-09 a revoked key gets 401 API_KEY_REVOKED', async () => {
    const { apiKey, secret } = await createKey(owner, ['read']);
    await owner.agent.call('delete', `${base}/api-keys/${apiKey.id}`);
    const res = await asKey(secret, 'get', base);
    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe('API_KEY_REVOKED');
  });

  it('T-SEC-09 an expired key gets 401 API_KEY_REVOKED (fake clock)', async () => {
    const { secret } = await createKey(owner, ['read'], { expiresInDays: 1 });
    h.clock.advance(DAY_MS - 1000);
    expect((await asKey(secret, 'get', base)).status).toBe(200);
    h.clock.advance(2000);
    const res = await asKey(secret, 'get', base);
    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe('API_KEY_REVOKED');
  });

  it('T-SEC-09 treats an unknown key ID, a wrong secret and a malformed key alike (401 UNAUTHENTICATED)', async () => {
    const { secret } = await createKey(owner, ['read']);
    const wrongSecret = `${secret.slice(0, 17)}${'A'.repeat(43)}`;
    const unknownId = `cfk_ZZZZZZZZZZZZ_${secretPartOf(secret)}`;
    const results = [
      await asKey(wrongSecret, 'get', base),
      await asKey(unknownId, 'get', base),
      await asKey('cfk_nonsense', 'get', base),
      await asKey('not-a-key', 'get', base),
    ];
    for (const res of results) {
      expect(res.status).toBe(401);
      expect(errorOf(res)).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Authentication is required.' });
    }
  });

  it('T-SEC-09 a wrong secret for a revoked key reveals nothing about the revocation', async () => {
    const { apiKey, secret } = await createKey(owner, ['read']);
    await owner.agent.call('delete', `${base}/api-keys/${apiKey.id}`);
    const res = await asKey(`${secret.slice(0, 17)}${'B'.repeat(43)}`, 'get', base);
    expect(errorOf(res).code).toBe('UNAUTHENTICATED');
  });

  it('ignores an invalid bearer on a public route and never falls back to the cookie', async () => {
    const pub = await request(h.app).get('/healthz').set('Authorization', 'Bearer cfk_bad');
    expect(pub.status).toBe(200);
    const cookieAndBadKey = await owner.agent
      .call('get', base)
      .set('Authorization', 'Bearer cfk_ZZZZZZZZZZZZ_' + 'A'.repeat(43));
    expect(cookieAndBadKey.status).toBe(401);
    expect(errorOf(cookieAndBadKey).code).toBe('UNAUTHENTICATED');
  });

  it('lets a valid key win over a cookie and needs no CSRF token or Origin', async () => {
    const { secret } = await createKey(owner, ['read']);
    const res = await viewer.agent.call('get', base).set('Authorization', `Bearer ${secret}`);
    expect(res.status).toBe(200);
    expect(OrganizationDtoSchema.parse(res.body).role).toBeNull();
    const post = await asKey(secret, 'post', `${base}/invitations`, { role: 'viewer' });
    expect(errorOf(post).code).toBe('SCOPE_INSUFFICIENT');
  });

  it('cannot use user-only routes', async () => {
    const { secret } = await createKey(owner, [...API_KEY_SCOPES]);
    expect((await asKey(secret, 'get', '/v1/session')).status).toBe(401);
    expect((await asKey(secret, 'post', '/v1/orgs', { name: 'x', slug: 'key-made-org' })).status).toBe(403);
    expect(await h.td.db.organization.count({ where: { slug: 'key-made-org' } })).toBe(0);
  });
});

describe('lastUsedAt throttle', () => {
  it('updates once for two calls within a minute and again after a minute', async () => {
    const { apiKey, secret } = await createKey(owner, ['read']);
    const lastUsed = async () =>
      (await h.td.db.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } })).lastUsedAt;
    expect(await lastUsed()).toBeNull();

    const t0 = h.clock.now();
    await asKey(secret, 'get', base);
    expect(await lastUsed()).toEqual(t0);

    h.clock.advance(30_000);
    await asKey(secret, 'get', base);
    h.clock.advance(29_000);
    await asKey(secret, 'get', base);
    expect(await lastUsed()).toEqual(t0);

    h.clock.advance(2000);
    const t1 = h.clock.now();
    await asKey(secret, 'get', base);
    expect(await lastUsed()).toEqual(t1);
  });
});

describe('log redaction', () => {
  it('redacts the authorization header with the shared redaction paths', () => {
    expect(REDACT_PATHS).toContain('req.headers.authorization');
    const lines: string[] = [];
    const log = pino(
      { redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' } },
      { write: (line: string) => lines.push(line) },
    );
    log.info({ req: { headers: { authorization: 'Bearer cfk_SECRET', cookie: 'cf_session=abc' } } }, 'probe');
    expect(lines.join('')).not.toContain('cfk_SECRET');
    expect(lines.join('')).not.toContain('cf_session=abc');
    expect(lines.join('')).toContain('[REDACTED]');
  });
});
