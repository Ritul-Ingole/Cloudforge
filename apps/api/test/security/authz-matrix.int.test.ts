import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PERMISSIONS } from '@cloudforge/application';
import { newId } from '@cloudforge/core';
import { expectNoSideEffects } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { openStream, startStreamServer } from '../helpers/sse.js';
import { WEB_ORIGIN } from '../helpers/harness.js';
import { ROOMY_POLICY, buildWorld, freshRequest, keyOf, routes } from './world.js';
import type { RouteEntry } from './world.js';

/**
 * CF-078: the role and API key scope matrix over HTTP, and the Auth column of API.md. The expected values are committed
 * in `permission-requests.json`, so these tests always run; when the specification pack is present the file is also
 * compared with it.
 */

type Role = 'owner' | 'admin' | 'developer' | 'viewer';
const ROLES: Role[] = ['owner', 'admin', 'developer', 'viewer'];
const SCOPES = ['read', 'environments:write', 'plans:approve-local', 'webhooks:manage'];
type Sample = { method: RouteEntry['method']; path: string; body?: unknown };
type Table = {
  matrix: Record<string, Record<Role, string> & { scope: string | null }>;
  routes: Record<string, string>;
  requests: Record<string, Sample>;
};
const table = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'permission-requests.json'), 'utf8'),
) as Table;

const PACK = path.resolve(import.meta.dirname, '../../../../Instructions/docs');
const hasPack = existsSync(PACK);

const w = await buildWorld('authz');
const { t, h, db } = w;
afterAll(() => w.r.close());

const awsTargetBody = () => ({
  name: `aws-${newId().slice(-8)}`,
  kind: 'aws',
  config: (awsConfig as { config: unknown }).config,
});
const awsConfig = {
  config: (await db.deploymentTarget.findUniqueOrThrow({ where: { id: w.lc.aws.id } })).config,
};

/**
 * Resolves the placeholders of a committed sample. A plan to approve is made fresh each time: an allowed caller
 * approves it, and the next caller must not be refused for that reason instead of for who it is.
 */
async function build(
  sample: Sample,
): Promise<{ method: RouteEntry['method']; url: string; body: object | undefined }> {
  const plan = async (name: string, kind: 'aws' | 'simulated'): Promise<string> =>
    sample.path.includes(name) ? (await w.approvablePlan(kind)).planId : 'unused';
  const url = w.fill(sample.path, {
    randomId: newId(),
    viewerId: t.viewer.id,
    awsPlanId: await plan(':awsPlanId', 'aws'),
    localPlanId: await plan(':localPlanId', 'simulated'),
  });
  const body =
    sample.body === ':awsTargetBody'
      ? awsTargetBody()
      : sample.body === ':approveBody'
        ? w.approveBody
        : (sample.body as object | undefined);
  return { method: sample.method, url, body };
}

function send(
  auth: { role: Role } | { key: string } | 'anonymous',
  sample: Awaited<ReturnType<typeof build>>,
) {
  if (typeof auth === 'object' && 'role' in auth) {
    const req = t[auth.role].agent.call(sample.method, sample.url, sample.body);
    return req.set('Idempotency-Key', newId());
  }
  let req = request(h.app)[sample.method](sample.url).set('Idempotency-Key', newId()).set('If-Match', '"1"');
  req = auth === 'anonymous' ? req.set('Origin', WEB_ORIGIN) : req.set('Authorization', `Bearer ${auth.key}`);
  return sample.body === undefined ? req : req.send(sample.body);
}

const codeOf = (res: Response): string => (res.body as { error?: { code?: string } }).error?.code ?? '';

async function createKey(scopes: string[]): Promise<string> {
  const res = await t.owner.agent.call('post', w.at('/api-keys'), { name: scopes.join('+'), scopes });
  expect(res.status).toBe(201);
  return (res.body as { secret: string }).secret;
}
const keys = Object.fromEntries(
  await Promise.all(SCOPES.map(async (s) => [s, await createKey([s])] as const)),
);
const allScopes = await createKey(SCOPES);

describe('T-SEC-15 the committed table', () => {
  it('T-SEC-15: covers every permission with a representative request, and every route permission', () => {
    expect(Object.keys(table.matrix).sort()).toEqual([...PERMISSIONS].sort());
    expect(Object.keys(table.requests).sort()).toEqual([...PERMISSIONS].sort());
    const unknown = routes().filter(
      (r) => !['public', 'authenticated'].includes(r.permission) && table.matrix[r.permission] === undefined,
    );
    expect(unknown).toEqual([]);
  });

  it('T-SEC-15: lists the auth of every non-public API route', () => {
    const missing = routes()
      .filter((r) => r.permission !== 'public' && table.routes[keyOf(r)] === undefined)
      .map(keyOf);
    expect(missing).toEqual([]);
  });

  it.skipIf(!hasPack)('T-SEC-15: equals AUTHZ_MATRIX section 2 and the API.md Auth column', () => {
    const md = readFileSync(path.join(PACK, 'security/AUTHZ_MATRIX.md'), 'utf8');
    const section = md.split('## 2.')[1]?.split('Notes:')[0] ?? '';
    const cell = (v: string): string => (v === '✓' ? 'yes' : v.startsWith('(c') ? v.slice(1, -1) : 'no');
    const matrix: Record<string, unknown> = {};
    for (const line of section.split('\n')) {
      const c = line
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((x) => x.trim());
      const name = /^`([a-z_.]+)`$/.exec(c[0] ?? '')?.[1];
      if (name === undefined || c.length !== 6) continue;
      matrix[name] = {
        owner: cell(c[1] ?? ''),
        admin: cell(c[2] ?? ''),
        developer: cell(c[3] ?? ''),
        viewer: cell(c[4] ?? ''),
        scope: /`([^`]+)`/.exec(c[5] ?? '')?.[1] ?? null,
      };
    }
    expect(table.matrix).toEqual(matrix);

    const api = readFileSync(path.join(PACK, 'specs/API.md'), 'utf8');
    const auth: Record<string, string> = {};
    for (const line of api.split('\n')) {
      const m = /^\| `(GET|POST|PUT|PATCH|DELETE) (\S+?)`[^|]*\|[^|]*\| *(S[^|]*?) *\|/.exec(line);
      if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined) continue;
      const rest = m[2].startsWith('/v1') ? m[2] : `/v1/orgs/{orgId}${m[2] === '/' ? '' : m[2]}`;
      auth[`${m[1].toLowerCase()} ${rest.replace(/\{(\w+)\}/g, ':$1')}`] =
        /K\[([^\]]+)\]/.exec(m[3])?.[1] ?? 'session';
    }
    // `session-401` and `session-redirect` are session-only routes that refuse a key themselves.
    const committed = Object.fromEntries(
      Object.entries(table.routes).map(([k, v]) => [k, v.startsWith('session') ? 'session' : v]),
    );
    expect(committed).toEqual(auth);
  });
});

describe('T-SEC-15 every permission against every role', () => {
  for (const permission of PERMISSIONS) {
    it(`T-SEC-15: ${permission}`, async () => {
      const row = table.matrix[permission];
      const sample = table.requests[permission];
      if (row === undefined || sample === undefined) throw new Error('not in the table');
      for (const role of ROLES) {
        const res = await send({ role }, await build(sample));
        if (row[role] === 'no') {
          expect(`${role} ${String(res.status)} ${codeOf(res)}`).toBe(`${role} 403 FORBIDDEN`);
        } else {
          expect(res.status, `${role}: ${JSON.stringify(res.body)}`).not.toBe(403);
          expect(res.status).not.toBe(401);
          expect(res.status).toBeLessThan(500);
        }
      }
    });
  }

  it('T-SEC-15: the conditions c1, c2 and c3 refuse when they do not hold', async () => {
    // c1: an admin cannot change an owner.
    const c1 = await t.admin.agent.call('patch', w.at(`/members/${t.owner.id}`), { role: 'viewer' });
    expect(c1.status).toBe(403);
    // c2: a developer cannot delete an environment that someone else created.
    const spec = await w.lc.createSpec();
    const mine = await w.lc.createEnvironment(spec.specId);
    await db.environment.update({ where: { id: mine.id }, data: { createdByUserId: t.owner.id } });
    const c2 = await t.developer.agent
      .call('delete', w.at(`/environments/${mine.id}`))
      .set('Idempotency-Key', newId());
    expect(c2.status).toBe(403);
    // c3: with the policy off, a developer cannot approve a local plan.
    await db.orgPolicy.update({
      where: { organizationId: w.org },
      data: { settings: { ...ROOMY_POLICY, developersCanApproveLocalTargets: false } },
    });
    const plan = await w.approvablePlan('simulated');
    const c3 = await t.developer.agent
      .call('post', w.at(`/plans/${plan.planId}/approvals`), w.approveBody)
      .set('Idempotency-Key', newId());
    expect(c3.status).toBe(403);
    await db.orgPolicy.update({ where: { organizationId: w.org }, data: { settings: ROOMY_POLICY } });
  });
});

describe('T-SEC-15 every permission against every API key scope', () => {
  for (const scope of SCOPES) {
    it(`T-SEC-15: a key with only ${scope}`, async () => {
      for (const permission of PERMISSIONS) {
        const sample = table.requests[permission];
        if (sample === undefined) throw new Error('not in the table');
        const built = await build(sample);
        const res = await send({ key: keys[scope] ?? '' }, built);
        const route = `${built.method} ${sample.path.replace(/:(randomId|awsPlanId|localPlanId|viewerId)/g, '')}`;
        const sessionOnly = Object.entries(table.routes).some(
          ([k, v]) => v.startsWith('session') && k.replace(/:\w+/g, '') === route,
        );
        const allowed = table.matrix[permission]?.scope === scope && !sessionOnly;
        if (allowed)
          expect([401, 403], `${permission}: ${JSON.stringify(res.body)}`).not.toContain(res.status);
        else
          expect(`${permission} ${String(res.status)} ${codeOf(res)}`).toBe(
            `${permission} 403 SCOPE_INSUFFICIENT`,
          );
      }
    });
  }

  it('T-SEC-15: every K[scope] route succeeds with a key that holds exactly that scope', async () => {
    const server = await startStreamServer(h);
    const wrong: string[] = [];
    let called = 0;
    try {
      for (const route of routes()) {
        const scope = table.routes[keyOf(route)];
        if (scope === undefined || scope.startsWith('session')) continue;
        called += 1;
        const key = keys[scope] ?? '';
        const fresh = await freshRequest(w, keyOf(route));
        const url = w.fill(route.path, fresh.ids);
        if (url.endsWith('/stream')) {
          const stream = await openStream(server.url, url, { bearer: key });
          if (stream.status !== 200) wrong.push(`${keyOf(route)}: ${String(stream.status)}`);
          stream.close();
          continue;
        }
        const res = await send(
          { key },
          { method: route.method, url, body: fresh.body ?? w.bodies[keyOf(route)] },
        );
        if (res.status < 200 || res.status >= 300) {
          wrong.push(`${keyOf(route)}: ${String(res.status)} ${codeOf(res)}`);
        }
      }
    } finally {
      await server.close();
    }
    expect(called).toBe(Object.values(table.routes).filter((v) => !v.startsWith('session')).length);
    expect(wrong).toEqual([]);
  }, 60_000);
});

describe('T-SEC-15 delete and extend with a key that holds only environments:write', () => {
  const environment = async (): Promise<string> => (await w.lc.simEnvironment()).envId;
  const row = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });
  const call = (key: string, method: 'delete' | 'post', url: string, body?: object) =>
    send({ key }, { method, url, body });

  it('T-SEC-15: delete answers 202 with the environment, and extend 200 with the hours added once', async () => {
    const key = keys['environments:write'] ?? '';
    const deleted = await environment();
    const del = await call(key, 'delete', w.at(`/environments/${deleted}`));
    expect(del.status).toBe(202);
    expect((del.body as { environment: { id: string } }).environment.id).toBe(deleted);

    const extended = await environment();
    const before = await row(extended);
    const res = await call(key, 'post', w.at(`/environments/${extended}/extend`), { hours: 1 });
    expect(res.status).toBe(200);
    expect((res.body as { id: string }).id).toBe(extended);
    const after = await row(extended);
    expect(after.expiresAt.getTime() - before.expiresAt.getTime()).toBe(3_600_000);
    expect(after.extensionCount).toBe(before.extensionCount + 1);
  });

  it('T-SEC-15: a read key gets 403 and changes nothing; another organization gets 404', async () => {
    const id = await environment();
    const stranger = await t.stranger.agent.call('post', `/v1/orgs/${t.otherOrg.id}/api-keys`, {
      name: 'other',
      scopes: ['environments:write'],
    });
    const foreign = (stranger.body as { secret: string }).secret;
    const snapshot = await w.snapshot();
    await expectNoSideEffects(db, await w.tables(), async () => {
      for (const [method, url, body] of [
        ['delete', w.at(`/environments/${id}`), undefined],
        ['post', w.at(`/environments/${id}/extend`), { hours: 1 }],
      ] as const) {
        const res = await call(keys['read'] ?? '', method, url, body);
        expect(`${String(res.status)} ${codeOf(res)}`).toBe('403 SCOPE_INSUFFICIENT');
      }
      for (const [method, path, body] of [
        ['delete', `/environments/${id}`, undefined],
        ['post', `/environments/${id}/extend`, { hours: 1 }],
      ] as const) {
        const res = await call(foreign, method, `/v1/orgs/${t.otherOrg.id}${path}`, body);
        expect(res.status).toBe(404);
      }
    });
    expect(await w.snapshot()).toEqual(snapshot);
  });
});

describe('T-SEC-15 session-only routes and anonymous callers', () => {
  it('T-SEC-15: all 41 session-only routes refuse a key with every scope, with no side effects', async () => {
    const list = routes().filter((r) => table.routes[keyOf(r)]?.startsWith('session') === true);
    expect(list).toHaveLength(41);
    const before = await w.snapshot();
    const wrong: string[] = [];
    await expectNoSideEffects(db, await w.tables(), async () => {
      for (const route of list) {
        const kind = table.routes[keyOf(route)];
        const res = await send(
          { key: allScopes },
          { method: route.method, url: w.fill(route.path), body: w.bodies[keyOf(route)] },
        );
        const got =
          kind === 'session-redirect'
            ? `${String(res.status)} ${res.headers['location'] ?? ''}`
            : `${String(res.status)} ${codeOf(res)}`;
        const want =
          kind === 'session-redirect'
            ? `302 ${WEB_ORIGIN}/sign-in`
            : kind === 'session-401'
              ? '401 UNAUTHENTICATED'
              : '403 SCOPE_INSUFFICIENT';
        if (got !== want) wrong.push(`${keyOf(route)}: ${got}, expected ${want}`);
      }
    });
    expect(wrong).toEqual([]);
    expect(await w.snapshot()).toEqual(before);
  });

  it('T-SEC-15: every non-public route answers 401 without credentials', async () => {
    const list = routes().filter((r) => r.permission !== 'public');
    expect(list.length).toBeGreaterThan(80);
    const wrong: string[] = [];
    for (const route of list) {
      const res = await send('anonymous', {
        method: route.method,
        url: w.fill(route.path),
        body: w.bodies[keyOf(route)],
      });
      if (res.status !== 401) wrong.push(`${keyOf(route)}: ${String(res.status)} ${codeOf(res)}`);
    }
    expect(wrong).toEqual([]);
  });

  it('T-SEC-15: the session-only check lets users through, leaves public routes alone and audits the refusal', async () => {
    const url = w.at(`/projects/${w.ids['projectId'] ?? ''}`);
    const user = await t.owner.agent.call('patch', url, { name: 'Renamed by a user' });
    expect(user.status).toBe(200);
    const anonymous = await request(h.app).patch(url).set('Origin', WEB_ORIGIN).send({ name: 'x' });
    expect(anonymous.status).toBe(401);
    const health = await request(h.app).get('/healthz').set('Authorization', `Bearer ${allScopes}`);
    expect(health.status).toBe(200);
    const setup = await request(h.app).get('/v1/github/setup');
    expect(setup.status).toBe(302);

    const denied = async (): Promise<number> =>
      await db.auditEvent.count({ where: { organizationId: w.org, action: 'authz.denied' } });
    const key = await createKey(['environments:write']);
    const before = await denied();
    for (let i = 0; i < 2; i += 1) {
      const res = await request(h.app).patch(url).set('Authorization', `Bearer ${key}`).send({ name: 'x' });
      expect(res.status).toBe(403);
      expect((res.body as { error: { message: string } }).error.message).toBe(
        'This endpoint requires a signed-in user.',
      );
    }
    // Sampled: two refusals within a minute write one row.
    expect((await denied()) - before).toBe(1);
  });
});
