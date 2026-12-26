import { newId } from '@cloudforge/core';
import { expectNoSideEffects } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { buildWorld, keyOf, routes } from './world.js';
import type { RouteEntry } from './world.js';

/**
 * CF-078: organization A (the stranger and their API key) against organization B's resources. Two variants: A's own
 * organization path with B's ID, and B's organization path. Both answer 404 and change nothing.
 */
const w = await buildWorld('tenant');
const { t, h, db } = w;
afterAll(() => w.r.close());

const otherOrg = t.otherOrg.id;
const made = await t.stranger.agent.call('post', `/v1/orgs/${otherOrg}/api-keys`, {
  name: 'attacker',
  scopes: ['read', 'environments:write', 'plans:approve-local', 'webhooks:manage'],
});
expect(made.status).toBe(201);
const attackerKey = (made.body as { secret: string }).secret;
const attackerKeyId = (made.body as { apiKey: { id: string } }).apiKey.id;

/** A secret name is not an ID: writing it under your own organization creates your own secret. */
const NAMED_WRITE = 'put /v1/orgs/:orgId/secrets/:name';
/** A key is refused before the lookup on session-only routes and on permissions no scope holds. */
const KEY_REFUSED = /^403 SCOPE_INSUFFICIENT$/;

const orgRoutes = routes().filter((r) => r.path.startsWith('/v1/orgs/:orgId'));
const idRoutes = orgRoutes.filter((r) => /:(?!orgId\b)\w+/.test(r.path));
const unsafe = (r: RouteEntry): boolean => r.method !== 'get';
const codeOf = (res: Response): string => (res.body as { error?: { code?: string } }).error?.code ?? '';

type Attacker = 'user' | 'key';
function send(who: Attacker, method: RouteEntry['method'], url: string, body?: object) {
  const req =
    who === 'user'
      ? t.stranger.agent.call(method, url, body)
      : request(h.app)[method](url).set('Authorization', `Bearer ${attackerKey}`);
  const headed = req.set('Idempotency-Key', newId()).set('If-Match', '"1"');
  return who === 'user' || body === undefined ? headed : headed.send(body);
}

/**
 * The tables a refused request may write to for its caller, limited to what it must not touch: B's audit and
 * idempotency rows, and every API key and session that is not the attacker's.
 */
async function untouchable() {
  return {
    audit: await db.auditEvent.findMany({ where: { organizationId: w.org }, orderBy: { id: 'asc' } }),
    idempotency: await db.idempotencyRecord.findMany({
      where: { organizationId: w.org },
      orderBy: { id: 'asc' },
    }),
    keys: await db.apiKey.findMany({ where: { id: { not: attackerKeyId } }, orderBy: { id: 'asc' } }),
    sessions: await db.session.findMany({
      where: { userId: { not: t.stranger.id } },
      orderBy: { id: 'asc' },
    }),
  };
}

/** Calls every route and returns the answers that are not a refusal, checking that nothing changed. */
async function attack(who: Attacker, list: RouteEntry[], org: string): Promise<string[]> {
  const wrong: string[] = [];
  const call = async (route: RouteEntry): Promise<void> => {
    const res = await send(who, route.method, w.fill(route.path, { orgId: org }), w.bodies[keyOf(route)]);
    const got = `${String(res.status)} ${codeOf(res)}`;
    const refused = res.status === 404 || (who === 'key' && KEY_REFUSED.test(got));
    if (!refused) wrong.push(`${who} ${keyOf(route)}: ${got}`);
  };
  for (const route of list.filter((r) => !unsafe(r))) await call(route);
  const before = await w.snapshot();
  const others = await untouchable();
  await expectNoSideEffects(db, await w.tables(), async () => {
    for (const route of list.filter(unsafe)) await call(route);
  });
  expect(await w.snapshot()).toEqual(before);
  expect(await untouchable()).toEqual(others);
  return wrong;
}

describe('T-SEC-01 / T-SEC-02 cross-tenant access', () => {
  it('T-SEC-01: every route with an ID has a sample, and the owner of B can read it (no vacuous 404)', async () => {
    expect(idRoutes.length).toBeGreaterThan(50);
    const unbuilt = idRoutes.filter((r) => {
      try {
        w.fill(r.path);
        return false;
      } catch {
        return true;
      }
    });
    expect(unbuilt.map(keyOf)).toEqual([]);
    const notReadable: string[] = [];
    for (const route of idRoutes.filter((r) => !unsafe(r))) {
      const res = await t.owner.agent.call('get', w.fill(route.path));
      if (res.status !== 200) notReadable.push(`${keyOf(route)}: ${String(res.status)} ${codeOf(res)}`);
    }
    expect(notReadable).toEqual([]);
  });

  for (const who of ['user', 'key'] as const) {
    it(`T-SEC-01 T-SEC-02: a ${who} of A, on A's organization path with B's IDs`, async () => {
      const list = idRoutes.filter((r) => keyOf(r) !== NAMED_WRITE);
      expect(await attack(who, list, otherOrg)).toEqual([]);
    });

    it(`T-SEC-01 T-SEC-02: a ${who} of A, on B's organization path`, async () => {
      expect(await attack(who, orgRoutes, w.org)).toEqual([]);
    });
  }

  it("T-SEC-02: writing a secret of the same name under A leaves B's secret alone", async () => {
    const read = () =>
      db.secret.findFirstOrThrow({ where: { organizationId: w.org, name: 'victim-secret' } });
    const before = await read();
    const res = await send('user', 'put', `/v1/orgs/${otherOrg}/secrets/victim-secret`, { value: 'mine' });
    expect(res.status).toBe(200);
    expect(await read()).toEqual(before);
  });

  it("T-SEC-02: B's IDs in a request body are not found either", async () => {
    const before = await w.snapshot();
    const spec = w.ids['specId'] ?? '';
    for (const [path, body] of [
      ['/projects', { repositoryId: w.ids['repoId'], name: 'Stolen' }],
      [
        '/environments',
        {
          projectId: w.ids['projectId'],
          name: 'stolen',
          specId: spec,
          ref: { type: 'branch', name: 'main' },
        },
      ],
      ['/ai/architect-proposals', { projectId: w.ids['projectId'], prompt: 'a web app' }],
    ] as const) {
      const res = await send('user', 'post', `/v1/orgs/${otherOrg}${path}`, body);
      expect(`${path} ${String(res.status)}`).toBe(`${path} 404`);
    }
    expect(await w.snapshot()).toEqual(before);
  });
});
