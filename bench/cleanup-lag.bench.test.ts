// BM-005 cleanup lag. Run: pnpm bench:lifecycle
// Ten simulated environments, each with a 1 h TTL, made ready by the real apply path. The fake clock is then set to
// each environment's expires_at + 60 s (one ttl-expiry job interval after expiry), the real ttl-expiry job requests
// the deletes, and the real consumer runs the destroys. Every run must end with all ten environments deleted, every
// destroy succeeded and every resource absent (AC-3). Two numbers are reported:
//   fakeLagSeconds  = deleted_at − expires_at, in fake-clock time. deleted_at is written from the injected clock
//                     (transitions.ts), which the harness set to the latest expires_at + 60 s. The value is set by
//                     the harness, not measured.
//   wallLatencyMs   = real time from the ttl-expiry job's request to the environment reading `deleted`, polled every
//                     20 ms. This is the measured cleanup work on this machine.
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { createProvisionerRegistry } from '@cloudforge/provisioner';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../apps/worker/src/consumer/loop.js';
import { createRegistry } from '../apps/worker/src/handlers/registry.js';
import { createRelay } from '../apps/worker/src/relay/relay.js';
import { ttlExpiryJob } from '../apps/worker/src/scheduler/jobs/ttl-expiry.js';
import { specYaml } from '../apps/api/test/helpers/lifecycle.js';
import { setupLifecycle } from '../apps/worker/test/api-harness.js';
import { createHarness, until } from '../apps/worker/test/helpers.js';
import { fmt, codeVersion, machineInfo, say, summarize, utcDate, writeResult } from './lib.js';

const ENVIRONMENTS = 10;
const JOB_INTERVAL_MS = 60_000;
let specCounter = 0;

const lc = await setupLifecycle('bench-cleanup');
const { r, t, db } = lc;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });

await db.orgPolicy.update({
  where: { organizationId: t.org.id },
  data: {
    settings: {
      ...DEFAULT_ORG_POLICY,
      quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
    },
  },
});

h.deps.adapters = createProvisionerRegistry();

const stops: (() => Promise<void>)[] = [];
function startWorker(): void {
  const queue = h.resetQueue();
  const relay = createRelay({ db: h.db, queue, clock: h.clock, logger: h.deps.logger, intervalMs: 20 });
  const consumer = createConsumer(h.deps, createRegistry('production'));
  relay.start();
  consumer.start();
  stops.push(async () => {
    await relay.stop();
    await consumer.stop({ graceSeconds: 2 });
  });
}
const stopWorkers = async (): Promise<void> => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
};

const ZERO = { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0 };
beforeEach(async () => {
  h.clock.set(new Date());
  await db.deploymentTarget.update({
    where: { id: lc.sim.id },
    data: { config: { kind: 'simulated', delays: ZERO, faults: [] } },
  });
  await db.artifact.deleteMany({ where: { organizationId: t.org.id } });
});
afterEach(stopWorkers);
afterAll(async () => {
  await stopWorkers();
  await h.close();
  await r.close();
});

const env = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });
const plan = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
const applyOp = (planId: string) => db.operation.findFirstOrThrow({ where: { planId, type: 'apply' } });
const envPath = (id: string, rest = '') => r.orgPath(`/environments/${id}${rest}`);
const jobContext = () => ({
  deps: h.deps,
  signal: new AbortController().signal,
  now: () => h.clock.now(),
  logger: h.deps.logger,
});

type Seed = { planId: string; envId: string; digest: string };

/** A sim environment with the 1 h TTL of BM-005 (the shared fixture spec says 4 h). */
async function oneHourEnvironment(): Promise<string> {
  const contentYaml = specYaml('notes-sim.yaml').replace('hours: 4', 'hours: 1');
  expect(contentYaml).toContain('hours: 1');
  specCounter += 1;
  const res = await t.developer.agent.call('post', r.orgPath(`/projects/${lc.project.id}/specs`), {
    name: `ttl-${String(specCounter)}`,
    contentYaml,
  });
  expect(res.status).toBe(201);
  const created = await lc.createEnvironment((res.body as { spec: { id: string } }).spec.id);
  const row = await env(created.id);
  const hours = (row.expiresAt.getTime() - row.createdAt.getTime()) / 3_600_000;
  expect(hours).toBeCloseTo(1, 1);
  return created.id;
}

async function awaiting(): Promise<Seed> {
  const envId = await oneHourEnvironment();
  const res = await t.developer.agent.call('post', envPath(envId, '/plans'), {});
  expect(res.status).toBe(201);
  const planId = (res.body as { id: string }).id;
  startWorker();
  await until(async () => (await plan(planId)).status === 'awaiting_approval', 10_000);
  await stopWorkers();
  const exec = await db.executionPlan.findFirstOrThrow({ where: { planId } });
  return { planId, envId, digest: exec.executionPlanDigest };
}

async function ready(): Promise<Seed> {
  const s = await awaiting();
  const res = await t.developer.agent.call('post', r.orgPath(`/plans/${s.planId}/approvals`), {
    executionPlanDigest: s.digest,
    acknowledgedCostUsdPerHour: '10',
    applyImmediately: true,
  });
  expect(res.status).toBe(201);
  startWorker();
  await until(async () => (await applyOp(s.planId)).status === 'succeeded', 10_000);
  await stopWorkers();
  expect((await env(s.envId)).status).toBe('ready');
  return s;
}

type Row = { envId: string; fakeLagSeconds: number; wallLatencyMs: number };

describe('BM-005 cleanup lag', () => {
  it(`${String(ENVIRONMENTS)} TTL-expired simulated environments are deleted, with the destroy and resources checked`, async () => {
    const seeds: Seed[] = [];
    for (let i = 0; i < ENVIRONMENTS; i += 1) seeds.push(await ready());

    const expiry = new Map<string, Date>();
    for (const s of seeds) expiry.set(s.envId, (await env(s.envId)).expiresAt);
    const latest = Math.max(...[...expiry.values()].map((d) => d.getTime()));
    h.clock.set(new Date(latest + JOB_INTERVAL_MS));

    const requestedAt = performance.now();
    await ttlExpiryJob.run(jobContext());
    const deletedAtWall = new Map<string, number>();
    startWorker();
    const poll = async () => {
      for (const s of seeds) {
        if (!deletedAtWall.has(s.envId) && (await env(s.envId)).status === 'deleted') {
          deletedAtWall.set(s.envId, performance.now());
        }
      }
      return deletedAtWall.size === seeds.length;
    };
    await until(poll, 60_000);
    await stopWorkers();

    const rows: Row[] = [];
    for (const s of seeds) {
      const row = await env(s.envId);
      expect(row.status).toBe('deleted');
      expect(row.deletedAt).not.toBeNull();
      const destroy = await db.operation.findFirstOrThrow({
        where: { environmentId: s.envId, type: 'destroy' },
        orderBy: { createdAt: 'desc' },
      });
      expect(destroy.status).toBe('succeeded');
      const resources = await db.resource.findMany({ where: { environmentId: s.envId } });
      expect(resources.every((res) => res.status === 'absent')).toBe(true);
      rows.push({
        envId: s.envId,
        fakeLagSeconds: ((row.deletedAt as Date).getTime() - (expiry.get(s.envId) as Date).getTime()) / 1000,
        wallLatencyMs: (deletedAtWall.get(s.envId) ?? Number.NaN) - requestedAt,
      });
    }

    const wall = summarize(rows.map((x) => x.wallLatencyMs));
    const fake = summarize(rows.map((x) => x.fakeLagSeconds));
    say(
      `BM-005: ${String(rows.length)} environments deleted; wall median ${fmt(wall.median)} ms, p95 ${fmt(wall.p95)} ms`,
    );
    say(`  fake-clock lag (harness-set) median ${fmt(fake.median)} s`);
    const file = writeResult(`${utcDate()}-cleanup-lag.json`, {
      benchmark: 'BM-005',
      date: utcDate(),
      code: codeVersion(),
      machine: machineInfo(),
      method: `${String(ENVIRONMENTS)} simulated environments, TTL 1 h, applied by the real apply path; fake clock set to the latest expires_at + 60 s; real ttl-expiry job, then real consumer destroys; wall latency polled every 20 ms from the job request`,
      caveat:
        'deleted_at comes from the injected clock, which the harness set to the latest expires_at + 60 s. fakeLagSeconds is set by the harness, not measured.',
      wallLatencyMs: wall,
      fakeLagSeconds: fake,
      rows,
    });
    say(`wrote ${file}`);
  }, 600_000);
});
