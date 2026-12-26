import http from 'node:http';
import { createLogger } from '@cloudforge/core';
import {
  createTelemetry,
  labelViolations,
  memoryExporters,
  resetLabelViolations,
  startTelemetry,
} from '@cloudforge/observability';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createSseHub } from '../src/sse/hub.js';
import { createHarness } from './helpers/harness.js';
import { setupOrg } from './helpers/people.js';
import { insertEvent, openStream, sessionCookie } from './helpers/sse.js';

/**
 * CF-077, API side: the `http.server` span and the HTTP metrics of the Express middleware, and the SSE gauge. The
 * SDK runs on in-memory exporters.
 */

const exporters = memoryExporters();
const spans = exporters.spans;
resetLabelViolations();
const handle = await startTelemetry({
  serviceName: 'api',
  version: '0.0.0-test',
  endpoint: null,
  logger: createLogger({ service: 'script', level: 'silent' }),
  overrides: { traceExporter: exporters.traceExporter, metricReader: exporters.metricReader },
});

const h = await createHarness();
const t = await setupOrg(h, 'otel');
const cookie = await sessionCookie(h, 'owner@otel.test');
afterAll(async () => {
  await handle.shutdown();
  await h.close();
});

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const points = exporters.points;
const total = (name: string, attrs: Record<string, string>) =>
  points(name)
    .filter((p) => Object.entries(attrs).every(([k, v]) => p.attributes[k] === v))
    .reduce((a, p) => a + (typeof p.value === 'number' ? p.value : 0), 0);
const count = (name: string, attrs: Record<string, string>) =>
  points(name)
    .filter((p) => Object.entries(attrs).every(([k, v]) => p.attributes[k] === v))
    .reduce(
      (a, p) => a + (typeof p.value === 'object' ? ((p.value as { count?: number }).count ?? 0) : 0),
      0,
    );

/** One request with a method Node accepts but no route knows. */
function rawRequest(url: string, method: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      res.resume();
      res.on('end', () => {
        resolve(res.statusCode ?? 0);
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('T-OBS HTTP telemetry middleware', () => {
  it('labels by route template, "unmatched" and "OTHER", leaves out SSE durations, and counts SSE connections', async () => {
    // A matched route with a query string.
    const ok = await request(h.app).get('/v1/meta?secret=hunter2&x=1');
    expect(ok.status).toBe(200);
    await request(h.app)
      .get('/healthz')
      .set('traceparent', `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
    expect((await request(h.app).get('/healthz').set('traceparent', 'garbage')).status).toBe(200);
    // A request no route takes, with an ID-like path and a query.
    const missing = await request(h.app).get(`/v1/orgs/${t.org.id}/nope/${t.org.id}?token=abc`);
    expect(missing.status).toBe(404);
    // An unknown method.
    const server = http.createServer(h.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    expect(await rawRequest(`http://127.0.0.1:${String(port)}/v1/meta`, 'PROPFIND')).toBeGreaterThanOrEqual(
      400,
    );
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });

    // The event stream: counted as a request, not observed in the duration histogram.
    const hub = createSseHub({
      db: h.deps.db,
      databaseUrl: h.td.url,
      logger: h.deps.logger,
      maxConnections: 10,
      telemetry: createTelemetry(),
    });
    await hub.start();
    const streamServer = http.createServer(buildApp({ ...h.deps, sseHub: hub }));
    await new Promise<void>((resolve) => streamServer.listen(0, '127.0.0.1', resolve));
    const streamUrl = `http://127.0.0.1:${String((streamServer.address() as { port: number }).port)}`;
    const client = await openStream(streamUrl, `/v1/orgs/${t.org.id}/stream`, { cookie });
    expect(client.status).toBe(200);
    const second = await openStream(streamUrl, `/v1/orgs/${t.org.id}/stream`, { cookie });
    // One event, two connections: one fan-out span.
    await insertEvent(h.td.db, { organizationId: t.org.id });
    await client.waitUntil(() => client.events().length === 1);
    await second.waitUntil(() => second.events().length === 1);
    await new Promise((r) => setTimeout(r, 100));
    const closedAt = Date.now();
    client.close();
    second.close();
    await hub.stop();
    streamServer.closeAllConnections();
    await new Promise<void>((resolve) => {
      streamServer.close(() => {
        resolve();
      });
    });

    // The SSE gauge follows subscribe and release.
    const conn = { organizationId: t.org.id, principalKey: 'user:test', onClose: () => undefined };
    const release = h.deps.sseHub.subscribe(conn as never);
    release();

    await handle.shutdown();

    expect(total('cf_http_requests_total', { route: '/v1/meta', method: 'GET', status_class: '2xx' })).toBe(
      1,
    );
    expect(total('cf_http_requests_total', { route: 'unmatched', method: 'GET', status_class: '4xx' })).toBe(
      1,
    );
    expect(total('cf_http_requests_total', { route: 'unmatched', method: 'OTHER' })).toBe(1);
    expect(total('cf_http_requests_total', { route: '/v1/orgs/:orgId/stream', status_class: '2xx' })).toBe(2);
    expect(count('cf_http_request_duration_seconds', { route: '/v1/meta' })).toBe(1);
    expect(count('cf_http_request_duration_seconds', { route: '/v1/orgs/:orgId/stream' })).toBe(0);

    for (const p of [...points('cf_http_requests_total'), ...points('cf_http_request_duration_seconds')]) {
      for (const v of Object.values(p.attributes)) {
        expect(String(v)).not.toMatch(UUID);
        expect(String(v)).not.toMatch(/hunter2|abc|nope/);
      }
    }
    const gauge = points('cf_sse_connections');
    expect(gauge.length).toBeGreaterThan(0);
    expect(gauge.at(-1)?.value).toBe(0);

    const httpSpans = spans.filter((s) => s.name === 'http.server');
    expect(httpSpans.length).toBeGreaterThanOrEqual(4);
    expect(httpSpans.map((s) => s.attributes['http.route'])).toContain('/v1/meta');
    expect(httpSpans.map((s) => s.attributes['http.request.method'])).toContain('OTHER');
    const ended = httpSpans.find((s) => s.attributes['http.route'] === '/v1/meta');
    expect(ended?.attributes['http.response.status_code']).toBe(200);
    for (const s of httpSpans) {
      expect(JSON.stringify(s.attributes)).not.toMatch(/hunter2|token=|\?|authorization|cookie/i);
      expect(JSON.stringify(s.attributes)).not.toMatch(UUID);
    }
    const fanouts = spans.filter((s) => s.name === 'sse.fanout');
    expect(fanouts).toHaveLength(1);
    expect(fanouts[0]?.attributes).toEqual({ 'cf.sse.connections': 2 });

    // The stream's request span ended when its headers were sent, not when the stream closed.
    const streamSpans = httpSpans.filter((s) => s.attributes['http.route'] === '/v1/orgs/:orgId/stream');
    expect(streamSpans).toHaveLength(2);
    for (const s of streamSpans) expect(s.endTime[0] * 1000 + s.endTime[1] / 1e6).toBeLessThan(closedAt - 50);

    // An incoming traceparent becomes the parent; a malformed one is ignored.
    const incoming = httpSpans.find((s) => s.spanContext().traceId === 'a'.repeat(32));
    expect(incoming?.parentSpanContext?.spanId).toBe('b'.repeat(16));
    expect(labelViolations()).toEqual([]);
  }, 30_000);
});
