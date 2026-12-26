import { createTransitionService } from '@cloudforge/application';
import { createLogger, newId, systemClock } from '@cloudforge/core';
import {
  createTelemetry,
  labelViolations,
  memoryExporters,
  resetLabelViolations,
  startTelemetry,
} from '@cloudforge/observability';
import type { SpanData } from '@cloudforge/observability';
import { afterAll, describe, expect, it } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import { createRegistry } from '../src/handlers/registry.js';
import { createRelay } from '../src/relay/relay.js';
import { setupLifecycle } from './api-harness.js';
import { createHarness, until } from './helpers.js';

/**
 * CF-077: a simulated lifecycle through the real API app and the real worker, with the OpenTelemetry SDK started
 * on in-memory exporters. Spans must link from the API request to the worker execution, and the metrics of
 * OBSERVABILITY section 2 must carry bounded labels.
 */

const exporters = memoryExporters();
const spans: SpanData[] = exporters.spans;
resetLabelViolations();
const handle = await startTelemetry({
  serviceName: 'api',
  version: '0.0.0-test',
  endpoint: null,
  logger: createLogger({ service: 'script', level: 'silent' }),
  environment: 'test',
  overrides: { traceExporter: exporters.traceExporter, metricReader: exporters.metricReader },
});

const lc = await setupLifecycle('wk-otel');
const { r, t, db } = lc;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });
// The simulator answers at once.
await db.deploymentTarget.update({
  where: { id: lc.sim.id },
  data: {
    config: {
      kind: 'simulated',
      delays: { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0 },
      faults: [],
    },
  },
});
// The worker side uses the real telemetry too, including the transition service that records time to ready.
const telemetry = createTelemetry();
h.deps.telemetry = telemetry;
h.deps.services.transitions = createTransitionService({
  db: h.db,
  // The real clock: durations are measured against database timestamps.
  clock: systemClock,
  logger: h.deps.logger,
  ids: { newId },
  telemetry,
});

const relay = createRelay({
  db: h.db,
  queue: h.resetQueue(),
  clock: h.clock,
  logger: h.deps.logger,
  intervalMs: 20,
  telemetry,
});
const consumer = createConsumer(h.deps, createRegistry('production'));
relay.start();
consumer.start();

let shutdown = false;
async function stopTelemetry(): Promise<void> {
  if (shutdown) return;
  shutdown = true;
  await relay.stop();
  await consumer.stop({ graceSeconds: 2 });
  await handle.shutdown();
}
afterAll(async () => {
  await stopTelemetry();
  await h.close();
  await r.close();
});

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe('T-OBS telemetry through a simulated lifecycle', () => {
  it('links the API request span to operation.execute and records the section 2 metrics with bounded labels', async () => {
    const { envId } = await lc.simEnvironment();
    // The plan is prepared by the worker; the request runs inside the API's http.server span.
    const created = await t.developer.agent.call('post', r.orgPath(`/environments/${envId}/plans`), {});
    expect(created.status).toBe(201);
    const planId = (created.body as { id: string }).id;
    await until(
      async () => (await db.plan.findUniqueOrThrow({ where: { id: planId } })).status === 'awaiting_approval',
      15_000,
    );
    const exec = await db.executionPlan.findFirstOrThrow({ where: { planId } });
    const approved = await t.developer.agent.call('post', r.orgPath(`/plans/${planId}/approvals`), {
      executionPlanDigest: exec.executionPlanDigest,
      acknowledgedCostUsdPerHour: '10',
      applyImmediately: true,
    });
    expect(approved.status).toBe(201);
    await until(
      async () => (await db.environment.findUniqueOrThrow({ where: { id: envId } })).status === 'ready',
      15_000,
    );
    const del = await t.developer.agent.call('delete', r.orgPath(`/environments/${envId}`));
    expect(del.status).toBe(202);
    await until(
      async () => (await db.environment.findUniqueOrThrow({ where: { id: envId } })).status === 'deleted',
      15_000,
    );
    await t.developer.agent.call('get', `${r.orgPath('/environments')}?limit=5&secret=hunter2`);
    await t.developer.agent.call('get', '/v1/does/not/exist?token=abc');

    await stopTelemetry();

    // ---- spans (AC-2)
    const named = (name: string) => spans.filter((s) => s.name === name);
    for (const name of [
      'http.server',
      'db.transaction',
      'compile',
      'outbox.relay.batch',
      'queue.receive',
      'operation.execute',
      'operation.phase',
    ]) {
      expect(named(name).length, name).toBeGreaterThan(0);
    }
    const byId = new Map(spans.map((s) => [s.spanContext().spanId, s]));
    // The traceparent is read inside the transaction that queues the operation, so the link points at a span below
    // the API request. Walk up to the request span.
    const requestOf = (spanId: string): SpanData | undefined => {
      for (
        let span = byId.get(spanId);
        span !== undefined;
        span = byId.get(span.parentSpanContext?.spanId ?? '')
      ) {
        if (span.name === 'http.server') return span;
      }
      return undefined;
    };
    const executes = named('operation.execute');
    const linkedToRequest = executes.filter((s) =>
      s.links.some((l) => requestOf(l.context.spanId) !== undefined),
    );
    expect(linkedToRequest.length).toBe(3); // prepare, apply and destroy, each queued by an API request
    const apply = executes.find((s) => s.attributes['cf.operation.type'] === 'apply' && s.links.length > 0);
    expect(apply?.attributes['cf.correlation_id']).toMatch(UUID);
    const request = requestOf(apply?.links[0]?.context.spanId ?? '');
    expect(request?.attributes['http.route']).toBe('/v1/orgs/:orgId/plans/:planId/approvals');
    expect(request?.attributes['http.request.method']).toBe('POST');
    expect(apply?.links[0]?.context.traceId).toBe(request?.spanContext().traceId);
    // Phase spans are children of operation.execute, in its trace.
    const phases = named('operation.phase').filter(
      (s) => s.parentSpanContext?.spanId === apply?.spanContext().spanId,
    );
    expect(phases.length).toBeGreaterThan(0);
    expect(phases.every((s) => typeof s.attributes['cf.phase'] === 'string')).toBe(true);
    expect(phases.every((s) => s.spanContext().traceId === apply?.spanContext().traceId)).toBe(true);
    // db.transaction spans hang under a request or the worker, and the request span carries no query or ID.
    const httpSpans = named('http.server');
    for (const s of httpSpans) {
      expect(JSON.stringify(s.attributes)).not.toMatch(UUID);
      expect(JSON.stringify(s.attributes)).not.toMatch(/hunter2|token=|\?/);
    }
    expect(httpSpans.some((s) => s.attributes['http.route'] === 'unmatched')).toBe(true);

    // ---- metrics (AC-1)
    const points = exporters.points;
    const counter = (name: string, attrs: Record<string, string>) =>
      points(name)
        .filter((p) => Object.entries(attrs).every(([k, v]) => p.attributes[k] === v))
        .reduce((a, p) => a + Number(p.value), 0);
    expect(counter('cf_operations_total', { type: 'apply', outcome: 'succeeded' })).toBeGreaterThanOrEqual(1);
    expect(counter('cf_operations_total', { type: 'prepare', outcome: 'succeeded' })).toBeGreaterThanOrEqual(
      1,
    );
    expect(counter('cf_operations_total', { type: 'destroy', outcome: 'succeeded' })).toBeGreaterThanOrEqual(
      1,
    );
    expect(points('cf_operation_duration_seconds').length).toBeGreaterThan(0);
    expect(points('cf_operation_phase_duration_seconds').length).toBeGreaterThan(0);
    expect(points('cf_compile_duration_seconds').length).toBeGreaterThan(0);
    expect(points('cf_time_to_ready_seconds').map((p) => p.attributes['target'])).toContain('simulated');
    expect(points('cf_cleanup_lag_seconds').length).toBeGreaterThan(0);
    expect(counter('cf_queue_messages_received_total', { result: 'processed' })).toBeGreaterThanOrEqual(3);
    expect(
      counter('cf_http_requests_total', {
        route: '/v1/orgs/:orgId/plans/:planId/approvals',
        status_class: '2xx',
      }),
    ).toBe(1);
    expect(counter('cf_http_requests_total', { route: 'unmatched', status_class: '4xx' })).toBe(1);
    expect(points('cf_http_request_duration_seconds').length).toBeGreaterThan(0);
    // No label of any metric looks like an ID, and none holds a raw path, query or secret.
    const everyLabel = exporters
      .metricNames()
      .flatMap((name) => points(name).flatMap((p) => Object.values(p.attributes).map(String)));
    expect(everyLabel.length).toBeGreaterThan(0);
    for (const v of everyLabel) {
      expect(v).not.toMatch(UUID);
      expect(v).not.toMatch(/hunter2|abc|does\/not\/exist/);
    }
    expect(labelViolations()).toEqual([]);
  }, 90_000);
});
