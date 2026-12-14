import { Writable } from 'node:stream';
import { PERMISSIONS } from '@cloudforge/application';
import { loadConfig } from '@cloudforge/config';
import { REDACT_PATHS } from '@cloudforge/core';
import { ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { createTestDatabase, testConfig } from '@cloudforge/test-utils';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.js';
import { createDeps } from '../src/deps.js';
import type { ApiDeps } from '../src/deps.js';
import { registeredRoutes, route } from '../src/http/route.js';

const WEB_ORIGIN = 'http://localhost:3000';
const INBOUND_ID = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';

// Log capture: same redaction as the real logger, written to memory.
const logLines: string[] = [];
const sink = new Writable({
  write(chunk: Buffer, _enc, done) {
    logLines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    done();
  },
});
const testLogger = pino({ level: 'info', redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' } }, sink);

const td = await createTestDatabase();
const deps: ApiDeps = {
  ...createDeps(loadConfig('api', testConfig({ DATABASE_URL: td.url }))),
  logger: testLogger,
};
const downDeps: ApiDeps = {
  ...createDeps(
    loadConfig(
      'api',
      testConfig({ DATABASE_URL: 'postgresql://cloudforge:cloudforge@127.0.0.1:1/cloudforge_down' }),
    ),
  ),
  logger: testLogger,
};

// Test-only routes, mounted before the not-found and error handlers.
const testRoutes = [
  route({
    method: 'post',
    path: '/v1/test/echo',
    permission: 'public',
    body: z.strictObject({ name: z.string(), nested: z.strictObject({ a: z.number() }).optional() }),
    handler: (req, res) => {
      res.status(200).json({ name: req.body.name });
      return Promise.resolve();
    },
  }),
  route({
    method: 'get',
    path: '/v1/test/boom',
    permission: 'public',
    handler: () => Promise.reject(new Error('internal detail at /srv/secret/path')),
  }),
  route({
    method: 'get',
    path: '/v1/test/needs-auth',
    permission: 'org.read',
    handler: () => Promise.resolve(),
  }),
] as const;

const app = buildApp(deps, { extraRoutes: [...testRoutes] });
const downApp = buildApp(downDeps);

afterAll(async () => {
  await deps.db.close();
  await downDeps.db.close();
  await td.drop();
});

beforeEach(() => {
  logLines.length = 0;
});

function envelope(body: unknown) {
  return ErrorEnvelopeSchema.parse(body);
}

describe('validation (T-API-01)', () => {
  it('T-API-01 returns 400 VALIDATION_FAILED with unknown_field details for unknown body fields', async () => {
    const res = await request(app)
      .post('/v1/test/echo')
      .send({ name: 'x', extra: 1, nested: { a: 1, 'b/c': 2 } });
    expect(res.status).toBe(400);
    const { error } = envelope(res.body);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/extra', code: 'unknown_field' }),
        expect.objectContaining({ path: '/nested/b~1c', code: 'unknown_field' }),
      ]),
    );
    expect(error.details).toHaveLength(2);
  });

  it('accepts a valid body', async () => {
    const res = await request(app).post('/v1/test/echo').send({ name: 'ok' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'ok' });
  });
});

describe('body parsing (T-API-02)', () => {
  it('T-API-02 returns 400 MALFORMED_JSON for invalid JSON', async () => {
    const res = await request(app)
      .post('/v1/test/echo')
      .set('Content-Type', 'application/json')
      .send('{"name":');
    expect(res.status).toBe(400);
    expect(envelope(res.body).error.code).toBe('MALFORMED_JSON');
  });

  it('T-API-02 returns 415 UNSUPPORTED_MEDIA_TYPE for a text/plain body', async () => {
    const res = await request(app).post('/v1/test/echo').set('Content-Type', 'text/plain').send('name=x');
    expect(res.status).toBe(415);
    expect(envelope(res.body).error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('T-API-02 returns 413 PAYLOAD_TOO_LARGE for a 300 KiB body', async () => {
    const res = await request(app)
      .post('/v1/test/echo')
      .send({ name: 'x'.repeat(300 * 1024) });
    expect(res.status).toBe(413);
    expect(envelope(res.body).error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('error envelope (T-API-03)', () => {
  it('T-API-03 matches ErrorEnvelopeSchema and X-Request-Id equals error.requestId', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    const { error } = envelope(res.body);
    expect(error.code).toBe('NOT_FOUND');
    expect(res.headers['x-request-id']).toBe(error.requestId);
  });

  it('T-API-03 keeps a valid inbound X-Request-Id and replaces an invalid one', async () => {
    const kept = await request(app).get('/nope').set('X-Request-Id', INBOUND_ID);
    expect(kept.headers['x-request-id']).toBe(INBOUND_ID);
    expect(envelope(kept.body).error.requestId).toBe(INBOUND_ID);

    const replaced = await request(app).get('/nope').set('X-Request-Id', 'not-a-uuid');
    const replacedId = envelope(replaced.body).error.requestId;
    expect(replacedId).not.toBe('not-a-uuid');
    expect(replaced.headers['x-request-id']).toBe(replacedId);
  });

  it('T-API-03 returns 500 INTERNAL without stack or internal message for unknown errors', async () => {
    const res = await request(app).get('/v1/test/boom');
    expect(res.status).toBe(500);
    const { error } = envelope(res.body);
    expect(error.code).toBe('INTERNAL');
    expect(JSON.stringify(res.body)).not.toMatch(/secret|stack|at /);
    expect(logLines.some((l) => l.includes('internal detail') && l.includes('"stack"'))).toBe(true);
  });

  it('returns 404 NOT_FOUND (never 500) for any org route', async () => {
    const res = await request(app).get('/v1/orgs/0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10/anything');
    expect(res.status).toBe(404);
    expect(envelope(res.body).error.code).toBe('NOT_FOUND');
  });

  it('returns 401 UNAUTHENTICATED for a permission route without a principal', async () => {
    const res = await request(app).get('/v1/test/needs-auth');
    expect(res.status).toBe(401);
    expect(envelope(res.body).error.code).toBe('UNAUTHENTICATED');
  });
});

describe('security headers and CORS (T-SEC-06)', () => {
  it('T-SEC-06 sets the helmet default security headers with their exact values', async () => {
    const res = await request(app).get('/healthz');
    expect(res.headers['content-security-policy']).toBe(
      "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';" +
        "frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';" +
        "script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests",
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('allows a CORS preflight from WEB_ORIGIN with credentials and the documented headers', async () => {
    const res = await request(app)
      .options('/v1/meta')
      .set('Origin', WEB_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type, X-CSRF-Token');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-allow-headers']).toBe(
      'Content-Type,X-CSRF-Token,Idempotency-Key,If-Match,X-Request-Id,X-Correlation-Id,Last-Event-ID',
    );
  });

  it('never echoes another origin in Access-Control-Allow-Origin', async () => {
    const res = await request(app)
      .options('/v1/meta')
      .set('Origin', 'http://evil.test')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).not.toBe('http://evil.test');
    expect(res.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);

    const simple = await request(app).get('/v1/meta').set('Origin', 'http://evil.test');
    expect(simple.headers['access-control-allow-origin']).not.toBe('http://evil.test');
    expect(simple.headers['access-control-expose-headers']).toContain('X-Request-Id');
  });
});

describe('request logging', () => {
  it('writes one JSON line per request with requestId and no body or cookie', async () => {
    await request(app)
      .post('/v1/test/echo')
      .set('X-Request-Id', INBOUND_ID)
      .set('Cookie', 'cf_session=cookie-value-must-not-be-logged')
      .send({ name: 'body-value-must-not-be-logged' });
    const line = logLines.find((l) => l.includes('request completed'));
    expect(line).toBeDefined();
    const record = JSON.parse(line ?? '{}') as Record<string, unknown>;
    expect(record).toMatchObject({
      requestId: INBOUND_ID,
      route: '/v1/test/echo',
      req: { method: 'POST' },
      res: { statusCode: 200 },
    });
    expect(typeof record.responseTime).toBe('number');
    expect(line?.match(/"requestId"/g)).toHaveLength(1);
    expect(line?.match(/"route"/g)).toHaveLength(1);
    const all = logLines.join('\n');
    expect(all).not.toContain('cookie-value-must-not-be-logged');
    expect(all).not.toContain('body-value-must-not-be-logged');
  });
});

describe('health and metadata', () => {
  it('GET /healthz returns ok', async () => {
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /readyz returns 200 when the database is reachable', async () => {
    const res = await request(app).get('/readyz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', checks: { db: 'ok', queue: 'skipped' } });
  });

  it('GET /readyz returns 503 SERVICE_UNAVAILABLE naming the db check when the database is down', async () => {
    const res = await request(downApp).get('/readyz');
    expect(res.status).toBe(503);
    const { error } = envelope(res.body);
    expect(error.code).toBe('SERVICE_UNAVAILABLE');
    expect(error.details).toEqual([expect.objectContaining({ code: 'check_failed', meta: { check: 'db' } })]);
    expect(res.headers['retry-after']).toBe('1');
  });

  it('GET /v1/meta returns version, commit and features from config', async () => {
    const res = await request(app).get('/v1/meta');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      version: '0.0.0',
      commit: 'dev',
      features: {
        aiProvider: 'mock',
        githubApp: false,
        fixtures: true,
        devLogin: true,
        targetKinds: ['simulated'],
      },
    });
  });

  it('registeredRoutes() lists the meta routes with permission public', () => {
    expect(registeredRoutes()).toEqual(
      expect.arrayContaining([
        { method: 'get', path: '/healthz', permission: 'public' },
        { method: 'get', path: '/readyz', permission: 'public' },
        { method: 'get', path: '/v1/meta', permission: 'public' },
      ]),
    );
  });
});

describe('application scaffold', () => {
  it('exports exactly the 38 AUTHZ_MATRIX section 2 permission names', () => {
    expect(PERMISSIONS).toHaveLength(38);
    expect(new Set(PERMISSIONS).size).toBe(38);
    expect(PERMISSIONS).toContain('targets.manage_aws');
    expect(PERMISSIONS).toContain('webhooks.manage');
  });
});
