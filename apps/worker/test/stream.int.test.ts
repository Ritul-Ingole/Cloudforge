import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import { createRegistry } from '../src/handlers/registry.js';
import { createRelay } from '../src/relay/relay.js';
import { openStream, sessionCookie, setupLifecycle, startStreamServer } from './api-harness.js';
import type { SseClient, StreamServer } from './api-harness.js';
import { createHarness, until } from './helpers.js';

const lc = await setupLifecycle('wk-stream');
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

const servers: StreamServer[] = [];
const clients: SseClient[] = [];
afterEach(async () => {
  await stopWorkers();
  for (const c of clients.splice(0)) c.close();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(async () => {
  await h.close();
  await r.close();
});

const envPath = (id: string, rest = '') => r.orgPath(`/environments/${id}${rest}`);

describe('event stream during a simulated apply', () => {
  it('T-EVT-02: events of a real apply arrive in sequence order, the environment filter keeps only its own, and a replay completes the history', async () => {
    const cookie = await sessionCookie(r.h, 'developer@wk-stream.test');
    const server = await startStreamServer(r.h);
    servers.push(server);
    const path = `/v1/orgs/${t.org.id}/stream`;

    const { envId } = await lc.simEnvironment();
    const all = await openStream(server.url, path, { cookie });
    const filtered = await openStream(server.url, `${path}?environmentId=${envId}`, { cookie });
    clients.push(all, filtered);
    expect([all.status, filtered.status]).toEqual([200, 200]);
    await until(() => Promise.resolve(server.hub.connectionCount() === 2), 5000);

    // An event of another environment: the unfiltered stream sees it, the filtered one does not.
    const strayEnv = newId();
    const stray = await db.domainEvent.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        type: 'environment.deleted',
        subjectKind: 'environment',
        subjectId: strayEnv,
        environmentId: strayEnv,
        data: { environmentId: strayEnv },
      },
    });

    const planned = await t.developer.agent.call('post', envPath(envId, '/plans'), {});
    expect(planned.status).toBe(201);
    const planId = (planned.body as { id: string }).id;
    startWorker();
    await until(
      async () => (await db.plan.findUniqueOrThrow({ where: { id: planId } })).status === 'awaiting_approval',
      10_000,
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
      10_000,
    );
    await until(
      () => Promise.resolve(filtered.events().some((e) => e.envelope.type === 'environment.ready')),
      5000,
    );
    await stopWorkers();
    // The worker is stopped, so every event is committed: wait until the stream has delivered the last one.
    const last = await db.domainEvent.findFirstOrThrow({
      where: { environmentId: envId },
      orderBy: { seq: 'desc' },
    });
    await until(() => Promise.resolve(filtered.sequences().includes(Number(last.seq))), 5000);

    // Arrival order is sequence order (one writer at a time here), and the types tell the story of the apply.
    const seqs = filtered.sequences();
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const types = filtered.events().map((e) => e.envelope.type);
    expect(types.indexOf('plan.created')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('plan.awaiting_approval')).toBeGreaterThan(types.indexOf('plan.created'));
    expect(types.indexOf('environment.ready')).toBeGreaterThan(types.indexOf('plan.awaiting_approval'));
    expect(types).toContain('operation.succeeded');
    expect(filtered.events().every((e) => e.envelope.environmentId === envId)).toBe(true);
    expect(filtered.sequences()).not.toContain(Number(stray.seq));
    expect(all.sequences()).toContain(Number(stray.seq));

    // The database holds exactly what the filtered stream delivered.
    const stored = await db.domainEvent.findMany({
      where: { environmentId: envId },
      orderBy: { seq: 'asc' },
    });
    // (the environment's creation event came before the stream was opened)
    expect(stored.map((e) => Number(e.seq)).filter((q) => q >= (seqs[0] ?? 0))).toEqual(seqs);

    // A replay from the first event returns every later event of the environment, once each. The 15 s lookback may
    // add earlier events of the same environment (here its creation, which this client never saw).
    const [firstSeq = 0] = seqs;
    const replay = await openStream(server.url, `${path}?environmentId=${envId}`, {
      cookie,
      lastEventId: String(firstSeq),
    });
    clients.push(replay);
    await replay.waitUntil(() => seqs.slice(1).every((q) => replay.sequences().includes(q)), 5000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const replayed = replay.sequences();
    expect(new Set(replayed).size).toBe(replayed.length);
    expect(replayed).toEqual([...replayed].sort((a, b) => a - b));
    expect(replayed.filter((q) => q > firstSeq)).toEqual(seqs.slice(1));
    const earlier = replayed.filter((q) => q < firstSeq);
    expect(earlier.every((q) => stored.some((e) => Number(e.seq) === q))).toBe(true);
    expect(replayed).not.toContain(firstSeq);
    expect(replay.resyncs()).toBe(0);
    // A few raw frames, for the record.
    console.info(`RAW_FRAMES ${JSON.stringify(filtered.frames.slice(0, 3).map((f) => f.raw.slice(0, 160)))}`);
  });
});
