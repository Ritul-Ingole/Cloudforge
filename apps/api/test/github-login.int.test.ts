import { Writable } from 'node:stream';
import { loadConfig } from '@cloudforge/config';
import { ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { AppError, REDACT_PATHS, createFakeClock, sha256Hex } from '@cloudforge/core';
import { createGithubClient } from '@cloudforge/repo-intel';
import {
  createFakeGithubOAuth,
  createFakeGithubServer,
  createTestDatabase,
  testConfig,
} from '@cloudforge/test-utils';
import { pino } from 'pino';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createDeps, createGithubSignIn } from '../src/deps.js';
import type { ApiDeps } from '../src/deps.js';
import { createGithubOAuth } from '../src/modules/auth/github-oauth.js';
import { signState } from '../src/modules/auth/github-state.js';

const WEB_ORIGIN = 'http://localhost:3000';
const CALLBACK_URL = 'http://localhost:4000/v1/auth/github/callback';
const START_TIME = '2027-01-05T10:00:00.000Z';

const logLines: string[] = [];
const sink = new Writable({
  write(chunk: Buffer, _enc, done) {
    logLines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    done();
  },
});
const testLogger = pino({ level: 'info', redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' } }, sink);

// Fake credentials only. The PEM header is assembled so no complete key block sits in the source.
const FAKE_PEM = ['-----BEGIN', 'PRIVATE KEY-----\nZmFrZQ==\n-----END', 'PRIVATE KEY-----'].join(' ');
const GITHUB_ENV = {
  GITHUB_APP_ENABLED: 'true',
  GITHUB_APP_ID: '123456',
  GITHUB_APP_SLUG: 'cloudforge-test',
  GITHUB_APP_CLIENT_ID: 'Iv1.fakeclientid',
  GITHUB_APP_CLIENT_SECRET: 'fake-client-secret-for-tests',
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(FAKE_PEM).toString('base64'),
  GITHUB_WEBHOOK_SECRET: 'fake-webhook-secret-0123456789',
};

const td = await createTestDatabase();
const baseDeps = createDeps(loadConfig('api', testConfig({ DATABASE_URL: td.url, ...GITHUB_ENV })));
const clock = createFakeClock(START_TIME);

const fakeOAuth = createFakeGithubOAuth({
  'code-octo': {
    githubUserId: 4242,
    login: 'octo',
    email: 'octo@example.test',
    name: 'Octo Cat',
    avatarUrl: 'https://avatars.githubusercontent.com/u/4242',
  },
  'code-octo-renamed': {
    githubUserId: 4242,
    login: 'octo-renamed',
    email: 'other-address@example.test',
    name: 'Octo Renamed',
    avatarUrl: 'https://avatars.githubusercontent.com/u/4242?v=2',
  },
  'code-has-email': {
    githubUserId: 5001,
    login: 'keeper',
    email: 'new-address@example.test',
    name: null,
    avatarUrl: null,
  },
  'code-no-email': {
    githubUserId: 5002,
    login: 'noemail',
    email: null,
    name: null,
    avatarUrl: null,
  },
  'code-new-user': {
    githubUserId: 6001,
    login: 'brandnew',
    email: null,
    name: null,
    avatarUrl: null,
  },
  'code-takes-alice': {
    githubUserId: 5003,
    login: 'impostor',
    email: 'ALICE@acme.test',
    name: 'Impostor',
    avatarUrl: null,
  },
});

const deps: ApiDeps = { ...baseDeps, logger: testLogger, clock, githubOAuth: fakeOAuth };
const app = buildApp(deps);

const alice = await deps.db.global.users.create({
  email: 'alice@acme.test',
  displayName: 'Alice',
  isDevUser: true,
});

const realFetch = fetch;
const blockedFetch = (): never => {
  throw new Error('real network access is not allowed in tests');
};

beforeAll(() => {
  // Any accidental real network call must fail the test.
  vi.stubGlobal('fetch', blockedFetch);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await deps.db.close();
  await td.drop();
});
beforeEach(() => {
  logLines.length = 0;
  clock.set(START_TIME);
});
afterEach(() => {
  clock.set(START_TIME);
});

function setCookies(res: Response): string[] {
  const header: unknown = res.headers['set-cookie'];
  return Array.isArray(header) ? header.filter((h): h is string => typeof h === 'string') : [];
}

function cookieNamed(res: Response, name: string): string | undefined {
  return setCookies(res).find((c) => c.startsWith(`${name}=`));
}

function valueOf(cookie: string | undefined): string {
  return /^[^=]+=([^;]*)/.exec(cookie ?? '')?.[1] ?? '';
}

type Started = { state: string; nonce: string; location: URL; res: Response };

async function start(returnTo?: string, target = app): Promise<Started> {
  const req = request(target).get('/v1/auth/github/start');
  const res = await (returnTo === undefined ? req : req.query({ returnTo }));
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location as string);
  return {
    state: location.searchParams.get('state') ?? '',
    nonce: valueOf(cookieNamed(res, 'cf_oauth_state')),
    location,
    res,
  };
}

function callback(
  params: { code?: string; state?: string },
  nonce: string | undefined,
  target = app,
): request.Test {
  const req = request(target).get('/v1/auth/github/callback').query(params);
  return nonce === undefined ? req : req.set('Cookie', `cf_oauth_state=${nonce}`);
}

function expectClearedNonce(res: Response): void {
  const cleared = cookieNamed(res, 'cf_oauth_state');
  expect(cleared).toBeDefined();
  expect(cleared).toMatch(/^cf_oauth_state=;/);
  expect(cleared).toContain('Max-Age=0');
  expect(cleared).toContain('Path=/v1/auth/github');
  expect(cleared).toContain('HttpOnly');
}

function expectFailure(res: Response, code: string): void {
  expect(res.status).toBe(302);
  expect(res.headers.location).toBe(`${WEB_ORIGIN}/sign-in?error=${code}`);
  expect(cookieNamed(res, 'cf_session')).toBeUndefined();
  expectClearedNonce(res);
}

async function lastFailureReason(): Promise<unknown> {
  const row = await td.db.auditEvent.findFirstOrThrow({
    where: { action: 'auth.login_failed' },
    orderBy: { occurredAt: 'desc' },
  });
  return row.metadata;
}

async function signIn(code: string, returnTo?: string): Promise<Response> {
  const { state, nonce } = await start(returnTo);
  return callback({ code, state }, nonce);
}

describe('start', () => {
  it('redirects to GitHub with a signed state and sets the nonce cookie', async () => {
    const { location, nonce, res, state } = await start('/o/acme');
    expect(`${location.origin}${location.pathname}`).toBe('https://github.test/login/oauth/authorize');
    expect(location.searchParams.get('redirect_uri')).toBe(CALLBACK_URL);
    expect(state).toMatch(/^[\w-]+\.[\w-]+$/);
    const cookie = cookieNamed(res, 'cf_oauth_state') ?? '';
    expect(nonce.length).toBeGreaterThanOrEqual(20);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/v1/auth/github');
    expect(cookie).toContain('Max-Age=600');
    expect(cookie).not.toContain('Secure');
    const payload = JSON.parse(Buffer.from(state.split('.')[0] ?? '', 'base64url').toString('utf8')) as {
      nonce: string;
      returnTo: string;
      exp: number;
    };
    expect(payload).toEqual({
      nonce,
      returnTo: '/o/acme',
      exp: Math.floor(clock.now().getTime() / 1000) + 600,
    });
  });

  it('adds Secure to the nonce cookie when COOKIE_SECURE=true', async () => {
    const config = loadConfig(
      'api',
      testConfig({ DATABASE_URL: td.url, COOKIE_SECURE: 'true', ...GITHUB_ENV }),
    );
    const { res } = await start('/', buildApp({ ...deps, config }));
    expect(cookieNamed(res, 'cf_oauth_state')).toContain('Secure');
  });

  it('returns 503 GITHUB_NOT_CONFIGURED when GitHub sign-in is disabled', async () => {
    const config = loadConfig('api', testConfig({ DATABASE_URL: td.url }));
    const res = await request(buildApp({ ...deps, config, githubOAuth: null })).get('/v1/auth/github/start');
    expect(res.status).toBe(503);
    expect(ErrorEnvelopeSchema.parse(res.body).error.code).toBe('GITHUB_NOT_CONFIGURED');
    expect(cookieNamed(res, 'cf_oauth_state')).toBeUndefined();
  });

  it.each([
    ['//evil.test'],
    ['https://evil.test'],
    ['/\\evil.test'],
    ['/\t/evil.test'],
    ['/ok\r\nSet-Cookie: x=1'],
    [`/${'a'.repeat(512)}`],
  ])('replaces the unsafe returnTo %j with / and redirects back to the web app', async (unsafe) => {
    const { state, nonce } = await start(unsafe);
    const res = await callback({ code: 'code-octo', state }, nonce);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/`);
  });

  it('uses / when returnTo is missing', async () => {
    const res = await signIn('code-octo');
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/`);
  });
});

describe('callback success', () => {
  it('AC-1 creates the user and a session, audits auth.login and redirects to returnTo', async () => {
    const res = await signIn('code-octo', '/o/acme');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/o/acme`);
    expectClearedNonce(res);

    const sessionCookie = cookieNamed(res, 'cf_session') ?? '';
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('SameSite=Lax');
    expect(sessionCookie).toContain('Max-Age=604800');

    const user = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 4242n } });
    expect(user).toMatchObject({
      githubLogin: 'octo',
      displayName: 'Octo Cat',
      email: 'octo@example.test',
      avatarUrl: 'https://avatars.githubusercontent.com/u/4242',
      isDevUser: false,
    });
    const audit = await td.db.auditEvent.findFirst({ where: { action: 'auth.login', actorId: user.id } });
    expect(audit).toMatchObject({ organizationId: null, outcome: 'success' });

    const session = await request(app)
      .get('/v1/session')
      .set('Cookie', `cf_session=${valueOf(sessionCookie)}`);
    expect(session.status).toBe(200);
    expect((session.body as { user: { id: string } }).user.id).toBe(user.id);
  });

  it('reuses the user for the same GitHub ID and updates login, name and avatar', async () => {
    await signIn('code-octo');
    const before = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 4242n } });
    const res = await signIn('code-octo-renamed');
    expect(res.status).toBe(302);
    expect(cookieNamed(res, 'cf_session')).toBeDefined();
    expect(await td.db.user.count({ where: { githubUserId: 4242n } })).toBe(1);
    const after = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 4242n } });
    expect(after.id).toBe(before.id);
    expect(after).toMatchObject({
      githubLogin: 'octo-renamed',
      displayName: 'Octo Renamed',
      avatarUrl: 'https://avatars.githubusercontent.com/u/4242?v=2',
    });
  });

  it('does not overwrite an email that is already stored', async () => {
    await signIn('code-octo');
    await signIn('code-octo-renamed');
    const user = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 4242n } });
    expect(user.email).toBe('octo@example.test');
  });

  it('keeps a stored email when the same user signs in with a different address', async () => {
    await td.db.user.create({
      data: {
        id: '01a27500-0000-7000-8000-000000005001',
        githubUserId: 5001n,
        displayName: 'Keeper',
        email: 'kept@example.test',
      },
    });
    const res = await signIn('code-has-email');
    expect(res.status).toBe(302);
    const user = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 5001n } });
    expect(user.email).toBe('kept@example.test');
    expect(user.githubLogin).toBe('keeper');
    expect(user.displayName).toBe('keeper');
  });

  it('sets the email on an existing user who has none', async () => {
    await signIn('code-has-email');
    await td.db.user.update({ where: { githubUserId: 5001n }, data: { email: null } });
    await signIn('code-has-email');
    const user = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 5001n } });
    expect(user.email).toBe('new-address@example.test');
  });

  it('creates a user without an email when GitHub gives none', async () => {
    const res = await signIn('code-no-email');
    expect(res.status).toBe(302);
    const user = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 5002n } });
    expect(user.email).toBeNull();
  });

  it('skips an email held by another user without a 500 and never links the accounts', async () => {
    const res = await signIn('code-takes-alice', '/o/acme');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/o/acme`);
    const user = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 5003n } });
    expect(user.id).not.toBe(alice.id);
    expect(user.email).toBeNull();
    const aliceAfter = await td.db.user.findUniqueOrThrow({ where: { id: alice.id } });
    expect(aliceAfter).toMatchObject({ githubUserId: null, email: 'alice@acme.test', isDevUser: true });
    expect(await td.db.session.count({ where: { userId: alice.id } })).toBe(0);
  });
});

describe('callback rejects bad state (AC-2)', () => {
  it('rejects a tampered payload', async () => {
    const { state, nonce } = await start('/o/acme');
    const [body = '', signature = ''] = state.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), returnTo: '/admin' }),
    ).toString('base64url');
    const res = await callback({ code: 'code-octo', state: `${forged}.${signature}` }, nonce);
    expectFailure(res, 'state_invalid');
    expect(await lastFailureReason()).toEqual({ reason: 'state_invalid' });
  });

  it('rejects a tampered signature', async () => {
    const { state, nonce } = await start();
    const flipped = `${state.slice(0, -1)}${state.endsWith('A') ? 'B' : 'A'}`;
    expectFailure(await callback({ code: 'code-octo', state: flipped }, nonce), 'state_invalid');
  });

  it('rejects a state signed with another secret', async () => {
    const forged = signState(Buffer.from('not-the-session-secret-not-the-secret'), {
      nonce: 'n1',
      returnTo: '/',
      exp: Math.floor(clock.now().getTime() / 1000) + 600,
    });
    expectFailure(await callback({ code: 'code-octo', state: forged }, 'n1'), 'state_invalid');
  });

  it('rejects an expired state (fake clock)', async () => {
    const { state, nonce } = await start();
    clock.advance(599_000);
    const stillValid = await callback({ code: 'code-octo', state }, nonce);
    expect(cookieNamed(stillValid, 'cf_session')).toBeDefined();

    const second = await start();
    clock.advance(601_000);
    expectFailure(await callback({ code: 'code-octo', state: second.state }, second.nonce), 'state_invalid');
  });

  it('rejects a missing nonce cookie', async () => {
    const { state } = await start();
    expectFailure(await callback({ code: 'code-octo', state }, undefined), 'state_invalid');
  });

  it('rejects a mismatched nonce cookie', async () => {
    const { state } = await start();
    expectFailure(await callback({ code: 'code-octo', state }, 'some-other-nonce'), 'state_invalid');
  });

  it('rejects a replayed callback because the nonce cookie was cleared', async () => {
    const { state, nonce } = await start();
    const first = await callback({ code: 'code-octo', state }, nonce);
    expect(cookieNamed(first, 'cf_session')).toBeDefined();
    expectClearedNonce(first);
    // The browser dropped the cleared cookie, so the replay carries no nonce.
    expectFailure(await callback({ code: 'code-octo', state }, undefined), 'state_invalid');
  });

  it('rejects a missing code, a missing state and repeated parameters', async () => {
    const { state, nonce } = await start();
    expectFailure(await callback({ state }, nonce), 'state_invalid');
    expectFailure(await callback({ code: 'code-octo' }, nonce), 'state_invalid');
    expectFailure(
      await request(app)
        .get(`/v1/auth/github/callback?code=a&code=b&state=${encodeURIComponent(state)}`)
        .set('Cookie', `cf_oauth_state=${nonce}`),
      'state_invalid',
    );
  });

  it('writes no session for any rejected callback', async () => {
    const before = await td.db.session.count();
    const { state } = await start();
    await callback({ code: 'code-octo', state }, 'wrong');
    expect(await td.db.session.count()).toBe(before);
  });
});

describe('callback failures', () => {
  it('redirects with github_unavailable when GitHub rejects the code', async () => {
    const res = await signIn('code-that-github-rejects');
    expectFailure(res, 'github_unavailable');
    expect(await lastFailureReason()).toEqual({ reason: 'github_unavailable' });
  });

  it.each(['GITHUB_RATE_LIMITED', 'GITHUB_UNAVAILABLE'])(
    'redirects with github_unavailable when the exchange fails with %s',
    async (code) => {
      const failing = buildApp({
        ...deps,
        githubOAuth: {
          authorizeUrl: (params) => fakeOAuth.authorizeUrl(params),
          exchangeUserCode: () => Promise.reject(new AppError(code, 'GitHub failed.')),
        },
      });
      const { state, nonce } = await start('/', failing);
      expectFailure(await callback({ code: 'code-octo', state }, nonce, failing), 'github_unavailable');
      expect(await lastFailureReason()).toEqual({ reason: 'github_unavailable' });
    },
  );

  it('redirects with github_unavailable when the real client is rate limited by GitHub', async () => {
    const fake = await createFakeGithubServer();
    // Only this test talks to a socket, and only to the local fake server.
    vi.stubGlobal('fetch', realFetch);
    const sessionsBefore = await td.db.session.count();
    try {
      fake.state.oauthCodes = {
        'code-live': { id: 1, login: 'x', name: null, avatar_url: null, email: null },
      };
      fake.route('GET', '/user', { status: 429, headers: { 'retry-after': '30' }, json: {} });
      const github = baseDeps.config.github;
      if (!github.enabled) throw new Error('test config must enable GitHub');
      const client = createGithubClient({
        ...github,
        baseUrl: fake.url,
        oauthBaseUrl: fake.url,
        timeoutMs: 1000,
      });
      const limited = buildApp({ ...deps, githubOAuth: createGithubSignIn(github, client) });
      const { state, nonce } = await start('/', limited);
      expectFailure(await callback({ code: 'code-live', state }, nonce, limited), 'github_unavailable');
      expect(fake.requests.some((r) => r.path === '/user')).toBe(true);
      expect(await td.db.session.count()).toBe(sessionsBefore);
    } finally {
      vi.stubGlobal('fetch', blockedFetch);
      await fake.close();
    }
  });

  it('redirects with github_not_configured when GitHub sign-in is disabled', async () => {
    const config = loadConfig('api', testConfig({ DATABASE_URL: td.url }));
    const disabled = buildApp({ ...deps, config, githubOAuth: null });
    const res = await callback({ code: 'code-octo', state: 'x.y' }, 'n', disabled);
    expectFailure(res, 'github_not_configured');
    expect(await lastFailureReason()).toEqual({ reason: 'github_not_configured' });
  });

  it('returns a JSON 500 without a stack for a non-GitHub error and still clears the nonce cookie', async () => {
    const failingDb = {
      ...deps.db,
      global: {
        ...deps.db.global,
        users: {
          ...deps.db.global.users,
          create: () => Promise.reject(new Error('database exploded at /srv/internal/path')),
        },
      },
    };
    const broken = buildApp({ ...deps, db: failingDb });
    const { state, nonce } = await start('/', broken);
    const res = await callback({ code: 'code-new-user', state }, nonce, broken);
    expect(res.status).toBe(500);
    const { error } = ErrorEnvelopeSchema.parse(res.body);
    expect(error.code).toBe('INTERNAL');
    expect(JSON.stringify(res.body)).not.toMatch(/stack|exploded|\/srv/);
    expectClearedNonce(res);
    expect(cookieNamed(res, 'cf_session')).toBeUndefined();
    // The 500 came from the injected failure, and the stack stayed in the server log.
    expect(logLines.some((line) => line.includes('database exploded') && line.includes('"stack"'))).toBe(
      true,
    );
  });
});

describe('AC-4: access tokens are never stored or logged', () => {
  const ACCESS_TOKEN = 'gho_FAKE_ACCESS_TOKEN_0123456789abcdef';
  const CLIENT_SECRET = GITHUB_ENV.GITHUB_APP_CLIENT_SECRET;
  const CODE = 'fake-code-from-github-redirect';

  it('keeps the token out of the database and the logs while using only the fixed GitHub URLs', async () => {
    const urls: string[] = [];
    const stubFetch = ((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      const json = (body: unknown) =>
        Promise.resolve(
          new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }),
        );
      if (url === 'https://github.com/login/oauth/access_token') return json({ access_token: ACCESS_TOKEN });
      if (url === 'https://api.github.com/user') {
        return json({ id: 7777, login: 'tokenuser', name: 'Token User', avatar_url: null });
      }
      if (url === 'https://api.github.com/user/emails') {
        return json([{ email: 'tokenuser@example.test', primary: true, verified: true }]);
      }
      return Promise.reject(new Error(`unexpected URL ${url}`));
    }) as typeof fetch;
    const real = createGithubOAuth({
      clientId: GITHUB_ENV.GITHUB_APP_CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetchImpl: stubFetch,
    });
    const realApp = buildApp({ ...deps, githubOAuth: real });

    const { state, nonce, location } = await start('/o/acme', realApp);
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    const res = await callback({ code: CODE, state }, nonce, realApp);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/o/acme`);
    await request(realApp)
      .get('/v1/session')
      .set('Cookie', `cf_session=${valueOf(cookieNamed(res, 'cf_session'))}`);

    expect(urls).toEqual([
      'https://github.com/login/oauth/access_token',
      'https://api.github.com/user',
      'https://api.github.com/user/emails',
    ]);

    const user = await td.db.user.findUniqueOrThrow({ where: { githubUserId: 7777n } });
    expect(user.email).toBe('tokenuser@example.test');
    const database = JSON.stringify(
      [
        await td.db.user.findMany(),
        await td.db.session.findMany(),
        await td.db.auditEvent.findMany(),
        await td.db.organization.findMany(),
      ],
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    );
    const logs = logLines.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of [ACCESS_TOKEN, CLIENT_SECRET, CODE, state, nonce, sha256Hex(ACCESS_TOKEN)]) {
      expect(database).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
  });
});
