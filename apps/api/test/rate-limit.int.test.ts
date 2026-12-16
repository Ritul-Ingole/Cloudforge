import { loadConfig } from '@cloudforge/config';
import { ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { testConfig } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { ApiDeps } from '../src/deps.js';
import { registeredRoutes, routesMarkedAuthRateLimit } from '../src/http/route.js';
import { AUTH_CLASS, classifyRequest } from '../src/middleware/rate-limit.js';
import { WEB_ORIGIN, createHarness } from './helpers/harness.js';
import type { Agent } from './helpers/harness.js';

// The harness app uses the test default multiplier (100). Each test builds its own app with the
// limits it needs, so counters are never shared between tests.
const h = await createHarness();
afterAll(async () => {
  await h.close();
});

function appWith(env: Record<string, string> = {}) {
  const config = loadConfig(
    'api',
    testConfig({ DATABASE_URL: h.td.url, RATE_LIMIT_MULTIPLIER: '1', ...env }),
  );
  const deps: ApiDeps = { ...h.deps, config };
  return buildApp(deps);
}

const ownerId = await h.createUser('owner@limits.test', 'owner');
const org = await h.seedOrg('limits-org', [{ userId: ownerId, role: 'owner' }]);
const owner: Agent = await h.login('owner@limits.test');

async function createKey(): Promise<string> {
  const res = await owner.call('post', `/v1/orgs/${org.id}/api-keys`, { name: 'k', scopes: ['read'] });
  return (res.body as { secret: string }).secret;
}

const devLogin = (app: ReturnType<typeof appWith>, email = 'nobody@limits.test') =>
  request(app).post('/v1/auth/dev-login').send({ email });

function errorOf(res: Response) {
  return ErrorEnvelopeSchema.parse(res.body).error;
}

describe('T-SEC-14 rate limit on auth endpoints', () => {
  it('T-SEC-14 allows 10 requests a minute per client IP and answers the 11th with 429 RATE_LIMITED', async () => {
    const app = appWith();
    for (let i = 1; i <= 10; i += 1) {
      expect((await devLogin(app)).status, `request ${String(i)}`).toBe(404);
    }
    const limited = await devLogin(app);
    expect(limited.status).toBe(429);

    const { error } = ErrorEnvelopeSchema.parse(limited.body);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.requestId).toBe(limited.headers['x-request-id']);
    expect(limited.headers['retry-after']).toMatch(/^\d+$/);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.headers['ratelimit']).toBeDefined();
    expect(limited.headers['ratelimit-policy']).toBeDefined();
    // Print the headers of a real 429 for the report.
    process.stdout.write(
      `429 headers: ${JSON.stringify(
        Object.fromEntries(
          Object.entries(limited.headers).filter(([k]) =>
            ['retry-after', 'ratelimit', 'ratelimit-policy', 'x-request-id', 'content-type'].includes(k),
          ),
        ),
      )}\n429 body: ${JSON.stringify(limited.body)}\n`,
    );
  });

  it('T-SEC-14 sends the draft-7 headers on allowed requests too', async () => {
    const app = appWith();
    const res = await devLogin(app);
    expect(res.headers['ratelimit']).toMatch(/limit=10/);
    expect(res.headers['ratelimit-policy']).toMatch(/^10;w=60/);
  });

  it('T-SEC-14 counts dev login, GitHub sign-in and invitation accept together, by IP', async () => {
    const app = appWith();
    for (let i = 0; i < 4; i += 1) await devLogin(app);
    for (let i = 0; i < 3; i += 1) await request(app).get('/v1/auth/github/start');
    for (let i = 0; i < 3; i += 1) {
      await request(app).get('/v1/auth/github/callback').query({ code: 'x', state: 'y' });
    }
    expect((await devLogin(app)).status).toBe(429);
  });

  it('T-SEC-14 does not let X-Forwarded-For choose the counter', async () => {
    const app = appWith();
    for (let i = 0; i < 10; i += 1) {
      await request(app)
        .post('/v1/auth/dev-login')
        .set('X-Forwarded-For', `10.0.0.${String(i)}`)
        .send({ email: 'n@limits.test' });
    }
    const res = await request(app)
      .post('/v1/auth/dev-login')
      .set('X-Forwarded-For', '203.0.113.99')
      .send({ email: 'n@limits.test' });
    expect(res.status).toBe(429);
  });

  it('T-SEC-14 applies the multiplier to every limit', async () => {
    const app = appWith({ RATE_LIMIT_MULTIPLIER: '2' });
    for (let i = 1; i <= 20; i += 1) {
      expect((await devLogin(app)).status, `request ${String(i)}`).toBe(404);
    }
    expect((await devLogin(app)).status).toBe(429);
  });

  it('T-SEC-14 turns limiting off with RATE_LIMIT_ENABLED=false', async () => {
    const app = appWith({ RATE_LIMIT_ENABLED: 'false' });
    for (let i = 0; i < 15; i += 1) expect((await devLogin(app)).status).toBe(404);
  });

  it('T-SEC-14 gives every app instance its own counters', async () => {
    const first = appWith();
    const second = appWith();
    for (let i = 0; i < 10; i += 1) await devLogin(first);
    expect((await devLogin(first)).status).toBe(429);
    expect((await devLogin(second)).status).toBe(404);
  });

  it('T-SEC-14 puts RateLimit and RateLimit-Policy in the CORS exposed headers', async () => {
    const res = await request(appWith()).get('/healthz').set('Origin', WEB_ORIGIN);
    const exposed = String(res.headers['access-control-expose-headers']).split(',');
    for (const name of [
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit',
      'RateLimit-Policy',
    ]) {
      expect(exposed).toContain(name);
    }
  });
});

describe('limits for sessions and keys', () => {
  it('limits an API key to 120 requests a minute, counted per key', async () => {
    const app = appWith();
    const first = await createKey();
    const second = await createKey();
    const get = (key: string) => request(app).get(`/v1/orgs/${org.id}`).set('Authorization', `Bearer ${key}`);
    for (let i = 1; i <= 120; i += 1) expect((await get(first)).status, `request ${String(i)}`).toBe(200);
    const limited = await get(first);
    expect(limited.status).toBe(429);
    expect(errorOf(limited).code).toBe('RATE_LIMITED');
    expect((await get(second)).status).toBe(200);
  });

  it('limits a signed-in user to 300 requests a minute, counted per user', async () => {
    const app = appWith();
    const otherId = await h.createUser('second@limits.test', 'second');
    await h.deps.db.forOrg(org.id).memberships.create({ userId: otherId, role: 'viewer' });
    const second = await h.login('second@limits.test', app);
    const first = await h.login('owner@limits.test', app);
    for (let i = 1; i <= 300; i += 1) {
      const res = await first.call('get', '/v1/orgs');
      expect(res.status, `request ${String(i)}`).toBe(200);
    }
    const limited = await first.call('get', '/v1/orgs');
    expect(limited.status).toBe(429);
    expect(errorOf(limited).code).toBe('RATE_LIMITED');
    expect((await second.call('get', '/v1/orgs')).status).toBe(200);
  });

  it('does not limit anonymous requests to other paths', async () => {
    const app = appWith();
    for (let i = 0; i < 40; i += 1) expect((await request(app).get('/healthz')).status).toBe(200);
  });
});

describe('request classes', () => {
  it('classifies requests by path and principal as API section 13 says', () => {
    const cases: [string, string, 'user' | 'api_key' | 'anonymous', string][] = [
      ['POST', '/v1/auth/dev-login', 'anonymous', 'auth'],
      ['POST', '/v1/auth/dev-login', 'user', 'auth'],
      ['GET', '/v1/auth/github/start', 'anonymous', 'auth'],
      ['GET', '/v1/auth/github/callback', 'anonymous', 'auth'],
      ['POST', '/v1/invitations/accept', 'user', 'auth'],
      ['POST', '/v1/webhooks/github', 'anonymous', 'webhook'],
      ['GET', '/v1/orgs', 'user', 'session'],
      ['GET', '/v1/orgs/x', 'api_key', 'key'],
      ['GET', '/healthz', 'anonymous', 'none'],
      ['GET', '/v1/meta', 'anonymous', 'none'],
      ['GET', '/v1/auth/dev-login', 'anonymous', 'none'],
      ['GET', '/v1/webhooks/github', 'anonymous', 'none'],
    ];
    for (const [method, path, kind, expected] of cases) {
      expect(classifyRequest(method, path, kind), `${method} ${path} ${kind}`).toBe(expected);
    }
  });

  it('every route declared with rateLimit: auth is in the auth class, and every auth-class path has such a route', () => {
    const marked = routesMarkedAuthRateLimit();
    expect(marked.length).toBeGreaterThanOrEqual(4);
    for (const route of marked) {
      expect(classifyRequest(route.method, route.path, 'anonymous'), `${route.method} ${route.path}`).toBe(
        'auth',
      );
    }
    for (const entry of AUTH_CLASS) {
      const matches = marked.filter(
        (m) =>
          m.method.toUpperCase() === entry.method &&
          ('path' in entry ? m.path === entry.path : m.path.startsWith(entry.prefix)),
      );
      expect(matches.length, JSON.stringify(entry)).toBeGreaterThan(0);
    }
    // Registered routes under the GitHub sign-in prefix must all be marked, so none escapes the limit.
    for (const route of registeredRoutes().filter((r) => r.path.startsWith('/v1/auth/github/'))) {
      expect(
        marked.some((m) => m.method === route.method && m.path === route.path),
        `${route.method} ${route.path}`,
      ).toBe(true);
    }
  });
});
