import { Writable } from 'node:stream';
import { ConfigError, loadConfig } from '@cloudforge/config';
import { ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { REDACT_PATHS, sha256Hex } from '@cloudforge/core';
import { createTestDatabase, testConfig } from '@cloudforge/test-utils';
import { pino } from 'pino';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createDeps } from '../src/deps.js';
import type { ApiDeps } from '../src/deps.js';
import { route } from '../src/http/route.js';

const WEB_ORIGIN = 'http://localhost:3000';

const logLines: string[] = [];
const sink = new Writable({
  write(chunk: Buffer, _enc, done) {
    logLines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    done();
  },
});
const testLogger = pino({ level: 'info', redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' } }, sink);

const td = await createTestDatabase();
const baseDeps = createDeps(loadConfig('api', testConfig({ DATABASE_URL: td.url })));
const deps: ApiDeps = { ...baseDeps, logger: testLogger };

function withConfig(overrides: Record<string, string>): ApiDeps {
  return { ...deps, config: loadConfig('api', testConfig({ DATABASE_URL: td.url, ...overrides })) };
}

// A test-only unsafe route that needs a signed-in user, so CSRF checks do not consume sessions.
const testRoutes = [
  route({
    method: 'post',
    path: '/v1/test/protected',
    permission: 'authenticated',
    handler: (_req, res) => {
      res.status(200).json({ ok: true });
      return Promise.resolve();
    },
  }),
];

const app = buildApp(deps, { extraRoutes: testRoutes });

const org = await deps.db.global.organizations.create({ slug: 'acme', name: 'Acme' });
const alice = await deps.db.global.users.create({
  email: 'alice@acme.test',
  displayName: 'Alice',
  isDevUser: true,
});
await deps.db.global.users.create({ email: 'bob@acme.test', displayName: 'Bob', isDevUser: false });
await deps.db.forOrg(org.id).memberships.create({ userId: alice.id, role: 'owner' });

afterAll(async () => {
  await deps.db.close();
  await td.drop();
});

beforeEach(() => {
  logLines.length = 0;
});

type Login = { token: string; csrfToken: string; cookie: string; body: Record<string, unknown> };

function setCookies(res: Response): string[] {
  const header: unknown = res.headers['set-cookie'];
  return Array.isArray(header) ? header.filter((h): h is string => typeof h === 'string') : [];
}

async function login(email = 'alice@acme.test', target = app): Promise<Login> {
  const res = await request(target).post('/v1/auth/dev-login').set('Origin', WEB_ORIGIN).send({ email });
  expect(res.status).toBe(200);
  const token = /^cf_session=([^;]+)/.exec(setCookies(res)[0] ?? '')?.[1] ?? '';
  const body = res.body as { csrfToken: string };
  return {
    token,
    csrfToken: body.csrfToken,
    cookie: `cf_session=${token}`,
    body: res.body as Record<string, unknown>,
  };
}

function errorOf(res: Response) {
  return ErrorEnvelopeSchema.parse(res.body).error;
}

function withoutRequestId(res: Response): unknown {
  return { status: res.status, error: { ...errorOf(res), requestId: '' } };
}

describe('dev login', () => {
  it('sets an HttpOnly, SameSite=Lax session cookie and returns the session', async () => {
    const res = await request(app)
      .post('/v1/auth/dev-login')
      .set('Origin', WEB_ORIGIN)
      .send({ email: 'alice@acme.test' });
    expect(res.status).toBe(200);
    const cookie = setCookies(res)[0] ?? '';
    expect(cookie).toMatch(/^cf_session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=604800');
    expect(cookie).not.toContain('Secure');
    expect(cookie).not.toContain('Domain');
    expect(res.body).toMatchObject({
      user: { id: alice.id, email: 'alice@acme.test', displayName: 'Alice' },
      memberships: [{ organization: { id: org.id, slug: 'acme', name: 'Acme' }, role: 'owner' }],
    });
  });

  it('adds Secure to the cookie when COOKIE_SECURE=true', async () => {
    const secureApp = buildApp(withConfig({ COOKIE_SECURE: 'true' }));
    const res = await request(secureApp)
      .post('/v1/auth/dev-login')
      .set('Origin', WEB_ORIGIN)
      .send({ email: 'alice@acme.test' });
    expect(setCookies(res)[0]).toContain('Secure');
  });

  it('matches the email case-insensitively', async () => {
    const res = await request(app).post('/v1/auth/dev-login').send({ email: 'ALICE@Acme.Test' });
    expect(res.status).toBe(200);
    expect((res.body as { user: { id: string } }).user.id).toBe(alice.id);
  });

  it('stores only the token hash and writes an auth.dev_login audit row without an organization', async () => {
    const { token } = await login();
    const rows = await td.db.session.findMany({ where: { tokenHash: sha256Hex(token) } });
    expect(rows).toHaveLength(1);
    const dump = JSON.stringify(await td.db.session.findMany());
    expect(dump).not.toContain(token);
    const audit = await td.db.auditEvent.findFirst({
      where: { action: 'auth.dev_login', actorId: alice.id },
    });
    expect(audit).toMatchObject({ organizationId: null, outcome: 'success' });
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it('T-SEC-14 returns the same 404 for an unknown email, a non-dev user and disabled dev login', async () => {
    const unknown = await request(app).post('/v1/auth/dev-login').send({ email: 'nobody@acme.test' });
    const nonDev = await request(app).post('/v1/auth/dev-login').send({ email: 'bob@acme.test' });
    const disabledApp = buildApp(withConfig({ AUTH_DEV_LOGIN_ENABLED: 'false' }));
    const disabled = await request(disabledApp).post('/v1/auth/dev-login').send({ email: 'alice@acme.test' });
    for (const res of [unknown, nonDev, disabled]) {
      expect(res.status).toBe(404);
      expect(errorOf(res).code).toBe('NOT_FOUND');
    }
    expect(withoutRequestId(nonDev)).toEqual(withoutRequestId(unknown));
    expect(withoutRequestId(disabled)).toEqual(withoutRequestId(unknown));
    expect(setCookies(disabled)).toEqual([]);
  });

  it('T-SEC-14 refuses production config with dev login enabled', () => {
    let caught: unknown;
    try {
      loadConfig(
        'api',
        testConfig({ NODE_ENV: 'production', AUTH_DEV_LOGIN_ENABLED: 'true', COOKIE_SECURE: 'true' }),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).issues.map((i) => i.variable)).toContain('AUTH_DEV_LOGIN_ENABLED');
  });

  it('T-SEC-14 does not mount the route when the process is production, even if dev login is enabled', async () => {
    const prodDeps: ApiDeps = { ...deps, config: { ...deps.config, nodeEnv: 'production' } };
    const res = await request(buildApp(prodDeps))
      .post('/v1/auth/dev-login')
      .send({ email: 'alice@acme.test' });
    expect(res.status).toBe(404);
    expect(setCookies(res)).toEqual([]);
  });

  it('T-SEC-05 rejects dev login from another browser Origin', async () => {
    const res = await request(app)
      .post('/v1/auth/dev-login')
      .set('Origin', 'http://evil.test')
      .send({ email: 'alice@acme.test' });
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('ORIGIN_FORBIDDEN');
    expect(setCookies(res)).toEqual([]);
  });

  it('rejects unknown body fields', async () => {
    const res = await request(app).post('/v1/auth/dev-login').send({ email: 'alice@acme.test', admin: true });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });
});

describe('GET /v1/session', () => {
  it('returns the user, memberships, csrfToken and the absolute expiry', async () => {
    const { cookie, csrfToken, token } = await login();
    const res = await request(app).get('/v1/session').set('Cookie', cookie);
    expect(res.status).toBe(200);
    const row = await td.db.session.findUniqueOrThrow({ where: { tokenHash: sha256Hex(token) } });
    expect(res.body).toEqual({
      user: {
        id: alice.id,
        displayName: 'Alice',
        githubLogin: null,
        email: 'alice@acme.test',
        avatarUrl: null,
      },
      csrfToken,
      expiresAt: row.absoluteExpiresAt.toISOString(),
      memberships: [{ organization: { id: org.id, slug: 'acme', name: 'Acme' }, role: 'owner' }],
    });
  });

  it('returns 401 UNAUTHENTICATED without a cookie', async () => {
    const res = await request(app).get('/v1/session');
    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe('UNAUTHENTICATED');
    expect(setCookies(res)).toEqual([]);
  });
});

describe('CSRF and Origin checks (T-SEC-05)', () => {
  it('T-SEC-05 rejects an unsafe cookie request without a CSRF token and has no side effects', async () => {
    const { cookie, token } = await login();
    const res = await request(app).post('/v1/auth/logout').set('Cookie', cookie).set('Origin', WEB_ORIGIN);
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('CSRF_INVALID');
    const row = await td.db.session.findUniqueOrThrow({ where: { tokenHash: sha256Hex(token) } });
    expect(row.revokedAt).toBeNull();
    expect(await td.db.auditEvent.count({ where: { action: 'auth.logout', actorId: alice.id } })).toBe(0);
  });

  it('T-SEC-05 rejects a wrong CSRF token, including one from another session', async () => {
    const first = await login();
    const second = await login();
    for (const bad of ['wrong', first.csrfToken.slice(0, -1), second.csrfToken]) {
      const res = await request(app)
        .post('/v1/test/protected')
        .set('Cookie', first.cookie)
        .set('Origin', WEB_ORIGIN)
        .set('X-CSRF-Token', bad)
        .send({});
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('CSRF_INVALID');
    }
  });

  it('T-SEC-05 rejects a wrong Origin even when the CSRF token is valid', async () => {
    const { cookie, csrfToken } = await login();
    const res = await request(app)
      .post('/v1/test/protected')
      .set('Cookie', cookie)
      .set('Origin', 'http://evil.test')
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('ORIGIN_FORBIDDEN');
  });

  it('T-SEC-05 checks Origin before the CSRF token', async () => {
    const { cookie } = await login();
    const res = await request(app)
      .post('/v1/test/protected')
      .set('Cookie', cookie)
      .set('Origin', 'http://evil.test')
      .set('X-CSRF-Token', 'wrong')
      .send({});
    expect(errorOf(res).code).toBe('ORIGIN_FORBIDDEN');
  });

  it('T-SEC-05 treats a missing Origin and Referer as ORIGIN_FORBIDDEN', async () => {
    const { cookie, csrfToken } = await login();
    const res = await request(app)
      .post('/v1/test/protected')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('ORIGIN_FORBIDDEN');
  });

  it('T-SEC-05 falls back to the Referer origin and accepts a valid token', async () => {
    const { cookie, csrfToken } = await login();
    const ok = await request(app)
      .post('/v1/test/protected')
      .set('Cookie', cookie)
      .set('Referer', `${WEB_ORIGIN}/o/acme/settings`)
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(ok.status).toBe(200);
    const bad = await request(app)
      .post('/v1/test/protected')
      .set('Cookie', cookie)
      .set('Referer', 'http://evil.test/page')
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(errorOf(bad).code).toBe('ORIGIN_FORBIDDEN');
  });

  it('T-SEC-05 accepts a valid Origin and token, and needs neither for safe methods', async () => {
    const { cookie, csrfToken } = await login();
    const post = await request(app)
      .post('/v1/test/protected')
      .set('Cookie', cookie)
      .set('Origin', WEB_ORIGIN)
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(post.status).toBe(200);
    const get = await request(app).get('/v1/session').set('Cookie', cookie);
    expect(get.status).toBe(200);
  });
});

describe('logout and session expiry', () => {
  it('revokes the session, clears the cookie, audits, and rejects reuse with SESSION_EXPIRED', async () => {
    const { cookie, csrfToken, token } = await login();
    const res = await request(app)
      .post('/v1/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', WEB_ORIGIN)
      .set('X-CSRF-Token', csrfToken);
    expect(res.status).toBe(204);
    const cleared = setCookies(res)[0] ?? '';
    expect(cleared).toMatch(/^cf_session=;/);
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain('HttpOnly');
    expect(cleared).toContain('SameSite=Lax');

    const row = await td.db.session.findUniqueOrThrow({ where: { tokenHash: sha256Hex(token) } });
    expect(row.revokedAt).not.toBeNull();
    const audit = await td.db.auditEvent.findFirst({
      where: { action: 'auth.logout', actorId: alice.id, targetId: row.id },
    });
    expect(audit).toMatchObject({ organizationId: null, outcome: 'success' });

    const reuse = await request(app).get('/v1/session').set('Cookie', cookie);
    expect(reuse.status).toBe(401);
    expect(errorOf(reuse).code).toBe('SESSION_EXPIRED');
    expect(setCookies(reuse)[0]).toContain('Max-Age=0');
  });

  it('returns SESSION_EXPIRED for a session past its idle expiry', async () => {
    const { cookie, token } = await login();
    await td.db.session.update({
      where: { tokenHash: sha256Hex(token) },
      data: { idleExpiresAt: new Date(Date.now() - 1000) },
    });
    const res = await request(app).get('/v1/session').set('Cookie', cookie);
    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe('SESSION_EXPIRED');
  });

  it('returns SESSION_EXPIRED and clears the cookie for an unknown token on a protected route', async () => {
    const res = await request(app).get('/v1/session').set('Cookie', 'cf_session=not-a-real-token');
    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe('SESSION_EXPIRED');
    expect(setCookies(res)[0]).toContain('Max-Age=0');
  });

  it('serves public routes anonymously and clears the cookie when the session cookie is invalid', async () => {
    const res = await request(app).get('/healthz').set('Cookie', 'cf_session=not-a-real-token');
    expect(res.status).toBe(200);
    expect(setCookies(res)[0]).toContain('Max-Age=0');
  });
});

describe('bearer header', () => {
  it('returns 401 UNAUTHENTICATED on a route that requires auth, even with a valid session cookie', async () => {
    const { cookie } = await login();
    const res = await request(app)
      .get('/v1/session')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer cfk_x_y');
    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe('UNAUTHENTICATED');
  });

  it('is ignored on public routes, which stay anonymous', async () => {
    const res = await request(app).get('/healthz').set('Authorization', 'Bearer cfk_x_y');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});

describe('secrets in logs', () => {
  it('never logs the session token, the CSRF token or cookie headers', async () => {
    const { cookie, csrfToken, token } = await login();
    await request(app).get('/v1/session').set('Cookie', cookie);
    await request(app)
      .post('/v1/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', WEB_ORIGIN)
      .set('X-CSRF-Token', csrfToken);
    await request(app).get('/v1/session').set('Cookie', cookie);
    expect(logLines.length).toBeGreaterThan(0);
    const all = logLines.join('\n');
    expect(all).not.toContain(token);
    expect(all).not.toContain(csrfToken);
    expect(all).not.toContain(sha256Hex(token));
    expect(all).not.toMatch(/cf_session/i);
  });
});
