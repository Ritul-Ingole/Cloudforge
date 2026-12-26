import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSecretMaterializer } from '@cloudforge/application';
import { newId } from '@cloudforge/core';
import { createSecretBox } from '@cloudforge/db';
import { createSecretScanner } from '@cloudforge/test-utils';
import { afterAll, describe, expect, it } from 'vitest';
import { createLoggerWithDestination } from '../../../../packages/core/src/logger.js';
import { createConsumer } from '../../src/consumer/loop.js';
import { createDispatcher } from '../../src/dispatcher/leader.js';
import { createRegistry } from '../../src/handlers/registry.js';
import { createRelay } from '../../src/relay/relay.js';
import { setupLifecycle } from '../api-harness.js';
import { createHarness, until } from '../helpers.js';
import { specYaml } from '../../../api/test/helpers/lifecycle.js';

/**
 * CF-078, T-SEC-12: plant secret values, run analyze, plan, apply, a failed apply with its diagnosis, an Architect
 * proposal and a delete on the simulated target with a webhook subscription, then search everything that came out.
 * It lives here because `apps/api` may not run the worker (dependency rules).
 *
 * Two occurrences are allowed, each removed from the searched copy by name: the webhook secret in the response that
 * creates it, and a spec env literal in spec content (spec responses and the `specYaml` of an Architect proposal).
 */

const random = (label: string): string => `cf-test-secret-${label}-${randomBytes(9).toString('hex')}`;
const scanner = createSecretScanner();
const ORG_SECRET = random('org');
const LITERAL = random('literal');
scanner.plant('org secret', ORG_SECRET);
scanner.plant('spec env literal', LITERAL);

const lc = await setupLifecycle('leak');
const { r, t, db } = lc;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });
const config = r.h.deps.config.secrets;
const box = createSecretBox(config.encryptionKey, config.encryptionKeyVersion);
h.deps.services.secrets = createSecretMaterializer({
  db: h.db,
  box,
  keyVersion: config.encryptionKeyVersion,
});
h.deps.logger = createLoggerWithDestination({ service: 'worker', level: 'debug' }, scanner.logDestination);

// Every request the model provider receives.
const provider = r.h.deps.modelProvider;
if (provider === null) throw new Error('the test needs the mock provider');
const generate = provider.generateStructured.bind(provider);
provider.generateStructured = (req) => {
  scanner.add('ai-request', req.metadata.feature, req);
  return generate(req);
};

const received: string[] = [];
const receiver = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    received.push(body);
    scanner.add('webhook-body', 'receiver', `${JSON.stringify(req.headers)} ${body}`);
    res.writeHead(200);
    res.end();
  });
});
await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
const receiverUrl = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/hook`;

const relay = createRelay({
  db: h.db,
  queue: h.resetQueue(),
  clock: h.clock,
  logger: h.deps.logger,
  intervalMs: 20,
});
const consumer = createConsumer(h.deps, createRegistry('production'));
const dispatcher = createDispatcher({
  db: h.db,
  clock: h.clock,
  logger: h.deps.logger,
  random: () => 0,
  open: (sealed) => box.open(sealed),
  allowLocalhost: true,
  databaseUrl: r.h.td.url,
  workerId: 'leak-test',
  timing: { fanoutMs: 20, deliverMs: 20, electionRetryMs: 50 },
});
relay.start();
consumer.start();
await dispatcher.start();
afterAll(async () => {
  await dispatcher.stop();
  await relay.stop();
  await consumer.stop({ graceSeconds: 2 });
  await new Promise<void>((resolve) => {
    receiver.close(() => {
      resolve();
    });
  });
  await h.close();
  await r.close();
});

type Method = 'get' | 'post' | 'put' | 'delete';
/** A call by a signed-in person; the body is searched after `strip` removes the allowed field. */
async function call<T>(
  method: Method,
  url: string,
  body?: unknown,
  strip: (b: Record<string, unknown>) => unknown = (b) => b,
  who = t.owner,
): Promise<T> {
  const res = await who.agent.call(method, url, body).set('Idempotency-Key', newId());
  expect(res.status, `${method} ${url}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
  scanner.add('api-response', `${method} ${url.replace(/[0-9a-f-]{36}/g, ':id')}`, [
    res.headers,
    strip(res.body as Record<string, unknown>),
  ]);
  return res.body as T;
}
const at = (suffix: string): string => r.orgPath(suffix);

/** Removes the spec text of spec content responses, after checking the literal really is in it. */
const withoutSpecText = (body: unknown): unknown =>
  JSON.parse(
    JSON.stringify(body, (key, value: unknown) =>
      (key === 'contentYaml' || key === 'specYaml') && typeof value === 'string' ? '[spec content]' : value,
    ),
  ) as unknown;

const SIM = { kind: 'simulated', delays: { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0 } };
const setFaults = (faults: Record<string, string | number>[]) =>
  db.deploymentTarget.update({ where: { id: lc.sim.id }, data: { config: { ...SIM, faults } } });
const environmentStatus = async (id: string): Promise<string> =>
  (await db.environment.findUniqueOrThrow({ where: { id } })).status;

describe('T-SEC-12 planted secrets', () => {
  it('T-SEC-12: appear in no log, event, outbox row, response, audit row, operation log, AI request or webhook', async () => {
    await setFaults([]);
    await call('put', at('/secrets/api-token'), { value: ORG_SECRET });

    const subscription = await call<{ subscription: { id: string }; secret: string }>(
      'post',
      at('/webhook-subscriptions'),
      { url: 'https://93.184.216.34/in', eventTypes: ['*'] },
      // Allowed: the creation response is the one place the webhook secret is shown.
      (b) => ({ ...b, secret: '[shown once]' }),
    );
    scanner.plant('webhook secret', subscription.secret);
    await db.webhookSubscription.update({
      where: { id: subscription.subscription.id },
      data: { url: receiverUrl },
    });

    await call('post', at(`/projects/${lc.project.id}/analyses`), {}, undefined, t.developer);

    const yaml = specYaml('notes-sim.yaml').replace(
      'DATABASE_URL:',
      `ORG_TOKEN: { secretRef: api-token }\n        API_TOKEN: { value: ${LITERAL} }\n        DATABASE_URL:`,
    );
    const spec = await call<{ spec: { id: string }; revision: { id: string; contentYaml: string } }>(
      'post',
      at(`/projects/${lc.project.id}/specs`),
      { name: 'leak', contentYaml: yaml },
      (b) => withoutSpecText(b),
      t.developer,
    );
    expect(spec.revision.contentYaml).toContain(LITERAL);

    const deploy = async (name: string) => {
      const env = await call<{ id: string }>(
        'post',
        at('/environments'),
        { projectId: lc.project.id, name, specId: spec.spec.id, ref: { type: 'branch', name: 'main' } },
        undefined,
        t.developer,
      );
      const plan = await call<{ id: string }>(
        'post',
        at(`/environments/${env.id}/plans`),
        {},
        undefined,
        t.developer,
      );
      await until(
        async () =>
          (await db.plan.findUniqueOrThrow({ where: { id: plan.id } })).status === 'awaiting_approval',
        15_000,
      );
      const exec = await db.executionPlan.findFirstOrThrow({ where: { planId: plan.id } });
      await call(
        'post',
        at(`/plans/${plan.id}/approvals`),
        {
          executionPlanDigest: exec.executionPlanDigest,
          acknowledgedCostUsdPerHour: '10',
          applyImmediately: true,
        },
        undefined,
        t.developer,
      );
      return { envId: env.id, planId: plan.id };
    };

    const good = await deploy('leak-ok');
    await until(async () => (await environmentStatus(good.envId)) === 'ready', 15_000);
    // The generated Postgres password, read through the secrets service the worker uses.
    const material = await h.deps.services.secrets.materialize({
      organizationId: t.org.id,
      environmentId: good.envId,
      targetKind: 'simulated',
      refs: [{ secretKey: 'pg', kind: 'generated', name: 'pg-db-password' }],
    });
    const generated = await db.secret.count({ where: { scopeKey: good.envId, name: 'pg-db-password' } });
    expect(generated).toBe(1);
    if (material.kind !== 'values') throw new Error('expected values');
    scanner.plant('generated Postgres password', material.values['pg'] ?? '');

    await setFaults([{ point: 'apply', mode: 'fail', times: 10, component: 'api' }]);
    const bad = await deploy('leak-bad');
    const failed = async () =>
      await db.operation.findFirst({ where: { environmentId: bad.envId, type: 'apply', status: 'failed' } });
    await until(async () => (await failed()) !== null, 15_000);
    const failedId = (await failed())?.id ?? '';
    await call('post', at(`/operations/${failedId}/diagnoses`), {}, undefined, t.developer);

    const proposal = await call<{ id: string; specYaml: string | null }>(
      'post',
      at('/ai/architect-proposals'),
      { projectId: lc.project.id, prompt: 'Keep the same services.', baseSpecRevisionId: spec.revision.id },
      (b) => withoutSpecText(b),
      t.developer,
    );

    await call('delete', at(`/environments/${good.envId}`), undefined, undefined, t.developer);
    await until(async () => (await environmentStatus(good.envId)) === 'deleted', 15_000);
    await until(() => Promise.resolve(received.some((b) => b.includes('environment.deleted'))), 15_000);

    // Every read a person can make of what happened.
    for (const url of [
      '',
      '/secrets',
      '/audit-events?limit=100',
      '/environments?includeDeleted=true',
      `/environments/${good.envId}`,
      `/environments/${good.envId}/events`,
      `/environments/${good.envId}/resources`,
      `/environments/${good.envId}/plans`,
      `/environments/${bad.envId}`,
      `/plans/${good.planId}`,
      `/plans/${bad.planId}`,
      '/operations?limit=100',
      `/operations/${failedId}`,
      `/operations/${failedId}/logs`,
      `/operations/${failedId}/diagnoses`,
      `/projects/${lc.project.id}/analyses`,
      '/ai/usage',
      '/webhook-subscriptions',
      `/webhook-subscriptions/${subscription.subscription.id}/deliveries?limit=100`,
    ]) {
      await call('get', at(url));
    }
    await call('get', at(`/specs/${spec.spec.id}`), undefined, (b) => withoutSpecText(b));
    await call('get', at(`/specs/${spec.spec.id}/revisions`), undefined, (b) => withoutSpecText(b));
    await call('get', at(`/ai/architect-proposals/${proposal.id}`), undefined, (b) => withoutSpecText(b));

    for (const line of r.h.logLines) scanner.add('log', 'api', line);
    const where = { organizationId: t.org.id };
    for (const row of await db.domainEvent.findMany({ where })) scanner.add('event', row.type, row);
    for (const row of await db.outboxMessage.findMany()) scanner.add('outbox', row.topic, row);
    for (const row of await db.auditEvent.findMany({ where })) scanner.add('audit', row.action, row);
    for (const row of await db.operationLogLine.findMany({ where })) {
      scanner.add('operation-log', row.operationId, row);
    }
    for (const row of await db.operation.findMany({ where })) scanner.add('database', 'operations', row);
    for (const row of await db.aiRequest.findMany({ where })) scanner.add('ai-record', 'ai_requests', row);
    for (const row of await db.aiProposal.findMany({ where })) {
      scanner.add('ai-record', 'ai_proposals', { ...row, specYaml: '[spec content]' });
    }
    for (const row of await db.aiDiagnosis.findMany({ where })) scanner.add('ai-record', 'ai_diagnoses', row);
    for (const row of await db.webhookDelivery.findMany({ where })) {
      scanner.add('database', 'webhook_deliveries', row);
    }
    for (const row of await db.idempotencyRecord.findMany({ where })) {
      // Stored copies of responses: spec text is spec content, and shown-once fields are already replaced.
      scanner.add('database', 'idempotency_records', withoutSpecText(row));
    }

    // Each channel really collected something.
    for (const channel of [
      'log',
      'event',
      'outbox',
      'audit',
      'api-response',
      'operation-log',
      'ai-request',
      'ai-record',
      'webhook-body',
    ] as const) {
      expect(scanner.count(channel), channel).toBeGreaterThan(0);
    }
    expect(scanner.count('ai-request')).toBeGreaterThanOrEqual(2);
    scanner.assertClean();
  }, 90_000);
});
