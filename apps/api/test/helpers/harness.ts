import { Writable } from 'node:stream';
import { loadConfig } from '@cloudforge/config';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { REDACT_PATHS, createFakeClock } from '@cloudforge/core';
import { createTestDatabase, testConfig } from '@cloudforge/test-utils';
import { pino } from 'pino';
import request from 'supertest';
import type { Response, Test } from 'supertest';
import { buildApp } from '../../src/app.js';
import { createDeps } from '../../src/deps.js';
import type { ApiDeps } from '../../src/deps.js';
import type { RouteDef } from '../../src/http/route.js';

export const WEB_ORIGIN = 'http://localhost:3000';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

/** A signed-in user: every call carries the session cookie, Origin and CSRF token. */
export type Agent = {
  userId: string;
  email: string;
  call(method: Method, path: string, body?: unknown): Test;
};

function setCookies(res: Response): string[] {
  const header: unknown = res.headers['set-cookie'];
  return Array.isArray(header) ? header.filter((h): h is string => typeof h === 'string') : [];
}

/**
 * A test database, an app with a fake clock and a captured log, plus helpers to create dev users
 * and sign them in through the real dev-login route.
 */
export async function createHarness(
  env: Record<string, string> = {},
  opts: {
    extraRoutes?: RouteDef<unknown, unknown>[];
    /** Replaces parts of the real dependencies, e.g. a repository provider backed by a fake GitHub. */
    overrides?: (base: ApiDeps) => Partial<ApiDeps>;
  } = {},
) {
  const td = await createTestDatabase();
  const clock = createFakeClock(new Date());
  const logLines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      logLines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
      done();
    },
  });
  const logger = pino({ level: 'info', redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' } }, sink);
  const config = loadConfig('api', testConfig({ DATABASE_URL: td.url, ...env }));
  const base = createDeps(config);
  const withLogger: ApiDeps = { ...base, logger, clock };
  const deps: ApiDeps = { ...withLogger, ...(opts.overrides?.(withLogger) ?? {}) };
  const app = buildApp(deps, opts.extraRoutes === undefined ? {} : { extraRoutes: opts.extraRoutes });

  async function createUser(email: string, displayName = email.split('@')[0] ?? email): Promise<string> {
    const user = await deps.db.global.users.create({ email, displayName, isDevUser: true });
    return user.id;
  }

  async function login(email: string, target = app): Promise<Agent> {
    // Always sign in through the real app; `target` only decides which app receives later calls.
    const res = await request(app).post('/v1/auth/dev-login').set('Origin', WEB_ORIGIN).send({ email });
    if (res.status !== 200) throw new Error(`dev login failed for ${email}: ${String(res.status)}`);
    const token = /^cf_session=([^;]+)/.exec(setCookies(res)[0] ?? '')?.[1] ?? '';
    const body = res.body as { csrfToken: string; user: { id: string } };
    return {
      userId: body.user.id,
      email,
      call(method, path, payload) {
        const req = request(target)
          [method](path)
          .set('Cookie', `cf_session=${token}`)
          .set('Origin', WEB_ORIGIN);
        const withToken = req.set('X-CSRF-Token', body.csrfToken);
        return payload === undefined ? withToken : withToken.send(payload as object);
      },
    };
  }

  /** Creates an organization directly in the database with the given members (no HTTP). */
  async function seedOrg(
    slug: string,
    members: { userId: string; role: 'owner' | 'admin' | 'developer' | 'viewer' }[],
  ) {
    const org = await deps.db.global.organizations.create({ slug, name: slug });
    for (const m of members) await deps.db.forOrg(org.id).memberships.create(m);
    await deps.db.forOrg(org.id).orgPolicies.create(DEFAULT_ORG_POLICY);
    return org;
  }

  return {
    td,
    deps,
    app,
    clock,
    logLines,
    createUser,
    login,
    seedOrg,
    async close() {
      await deps.db.close();
      await td.drop();
    },
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;
