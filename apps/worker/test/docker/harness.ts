import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { createProvisionerRegistry } from '@cloudforge/provisioner';
import { createMemoryQueue } from '@cloudforge/queue';
import type { LocalDockerSettings } from '@cloudforge/provisioner';
import {
  REPO_ROOT,
  SHARED_DATA_DIR,
  requireDockerAndTerraform,
  sweepScope,
  type DockerTestEnv,
} from '@cloudforge/test-utils';
import { expect } from 'vitest';
import { createConsumer } from '../../src/consumer/loop.js';
import { createRegistry } from '../../src/handlers/registry.js';
import { retryDispatchJob } from '../../src/scheduler/jobs/retry-dispatch.js';
import { createRelay } from '../../src/relay/relay.js';
import { setupLifecycle } from '../api-harness.js';
import { createHarness, until } from '../helpers.js';

/**
 * Shared setup of the real-Docker tests (`*.docker.test.ts`). Each file gets its own organization, repository,
 * project and `local` target, runs the real local_docker adapter with the real Terraform binary, and drives the
 * worker in process with the memory queue. Nothing here touches an AWS target.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md
 */

/** The demo API and its database, for the local target. The API is public, so its host port is published. */
export const LOCAL_SPEC = `apiVersion: cloudforge.dev/v1
kind: EnvironmentSpec
metadata:
  name: docker-api
spec:
  target: local
  ttl: { hours: 1 }
  components:
    - name: api
      type: container-service
      build: { context: api }
      port: 8080
      expose: public
      healthCheck: { path: /healthz }
      env:
        DATABASE_URL: { fromComponent: { name: db, output: connectionUrl } }
      dependsOn: [db]
    - name: db
      type: postgres
      postgres: { version: '17', database: notes, user: notes, seed: { sqlFile: db/seed.sql } }
`;

const LOCAL_PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin';
const POSTGRES_BASE = (
  JSON.parse(readFileSync(path.join(REPO_ROOT, 'infra/local/images.json'), 'utf8')) as { postgres: string }
).postgres;

export type Docker = DockerTestEnv;

/** Resolves the tools once per file. Null when the suite is skipped (CF_TEST_DOCKER unset). */
export async function dockerEnvOrSkip(): Promise<Docker | null> {
  return requireDockerAndTerraform();
}

export async function setupLocal(tag: string, docker: Docker) {
  const lc = await setupLifecycle(tag);
  const { t, db, r } = lc;
  const h2 = await createHarness({}, { td: r.h.td, db: r.h.deps.db });
  const localTarget = await db.deploymentTarget.create({
    data: {
      id: newId(),
      organizationId: t.org.id,
      name: 'local',
      kind: 'local_docker',
      config: { kind: 'local_docker', maxConcurrentApplies: 2 },
      enabled: true,
      liveEnabled: false,
    },
  });
  await db.repository.updateMany({ where: { organizationId: t.org.id }, data: { trustedForBuild: true } });
  await db.orgPolicy.update({
    where: { organizationId: t.org.id },
    data: {
      settings: {
        ...DEFAULT_ORG_POLICY,
        quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
      },
    },
  });

  const settings: LocalDockerSettings = {
    enabled: true,
    terraformBin: docker.terraformBin,
    dockerHost: docker.dockerHost,
    home: docker.home,
    path: LOCAL_PATH,
    dataDir: SHARED_DATA_DIR,
    modulesDir: path.join(REPO_ROOT, 'infra/modules/local-docker'),
    providerLockFile: path.join(REPO_ROOT, 'infra/provider-locks/local-docker/.terraform.lock.hcl'),
    postgresBaseImage: POSTGRES_BASE,
    logger: h2.deps.logger,
  };
  h2.deps.adapters = createProvisionerRegistry({ localDocker: settings });
  h2.deps.dataDir = SHARED_DATA_DIR;

  // One in-memory queue for the whole file. A new queue per start would strand any message a relay had already
  // sent to the previous one (the outbox row is marked sent), so no later worker would ever see it.
  const queue = createMemoryQueue();
  h2.deps.queue = queue;

  const stops: (() => Promise<void>)[] = [];
  const startWorker = (): void => {
    const relay = createRelay({ db: h2.db, queue, clock: h2.clock, logger: h2.deps.logger, intervalMs: 20 });
    const consumer = createConsumer(h2.deps, createRegistry('production'));
    relay.start();
    consumer.start();
    stops.push(async () => {
      await relay.stop();
      await consumer.stop({ graceSeconds: 5 });
    });
  };
  const stopWorkers = async (): Promise<void> => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
  };

  const project = lc.project;
  const specRes = await t.developer.agent.call('post', r.orgPath(`/projects/${project.id}/specs`), {
    name: `local-${lc.next('spec')}`,
    contentYaml: LOCAL_SPEC,
  });
  if (specRes.status !== 201) throw new Error(`local spec rejected: ${String(specRes.status)}`);
  const specId = (specRes.body as { spec: { id: string } }).spec.id;

  const op = (id: string) => db.operation.findUniqueOrThrow({ where: { id } });
  const planOf = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
  const envOf = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });

  /** Creates an environment and runs its prepare with the worker until the plan awaits approval. */
  async function planned(name = lc.next('env')): Promise<{ envId: string; planId: string; digest: string }> {
    const env = await lc.createEnvironment(specId, name);
    const res = await t.developer.agent.call('post', r.orgPath(`/environments/${env.id}/plans`), {});
    if (res.status !== 201)
      throw new Error(`plan rejected: ${String(res.status)} ${JSON.stringify(res.body)}`);
    const planId = (res.body as { id: string }).id;
    startWorker();
    try {
      await until(async () => {
        const status = (await planOf(planId)).status;
        if (status === 'failed') {
          const failure = (await planOf(planId)).statusReason;
          throw new Error(`prepare failed: ${String(failure)}`);
        }
        return status === 'awaiting_approval';
      }, 600_000);
    } finally {
      await stopWorkers();
    }
    const exec = await db.executionPlan.findFirstOrThrow({ where: { planId } });
    return { envId: env.id, planId, digest: exec.executionPlanDigest };
  }

  /** Approves the plan; the apply is queued and the worker is not running yet. */
  async function approve(p: { planId: string; digest: string }) {
    const res = await t.developer.agent.call('post', r.orgPath(`/plans/${p.planId}/approvals`), {
      executionPlanDigest: p.digest,
      acknowledgedCostUsdPerHour: '0',
      applyImmediately: true,
    });
    expect(res.status).toBe(201);
    return db.operation.findFirstOrThrow({ where: { planId: p.planId, type: 'apply' } });
  }

  /** Runs the worker until an operation reaches one of the given statuses, then stops it. */
  async function runUntil(operationId: string, statuses: string[], timeoutMs = 900_000) {
    startWorker();
    try {
      await until(async () => statuses.includes((await op(operationId)).status), timeoutMs);
    } finally {
      await stopWorkers();
    }
    return op(operationId);
  }

  /**
   * Makes a `retry_wait` operation due now and dispatches it, as the scheduler does after its backoff. Nothing else
   * in these tests waits for the backoff, so this is the only way a retry runs in a test.
   */
  async function retryNow(operationId: string): Promise<void> {
    await until(async () => (await op(operationId)).status === 'retry_wait', 60_000);
    await db.operation.update({ where: { id: operationId }, data: { nextAttemptAt: new Date(0) } });
    await retryDispatchJob.run({
      deps: h2.deps,
      signal: new AbortController().signal,
      now: () => h2.clock.now(),
      logger: h2.deps.logger,
    });
  }

  /** Deletes an environment through the API and runs the destroy to its end. Returns the destroy operation. */
  async function destroy(envId: string) {
    const del = await t.developer.agent.call('delete', r.orgPath(`/environments/${envId}`), {});
    if (del.status !== 202)
      throw new Error(`delete rejected: ${String(del.status)} ${JSON.stringify(del.body)}`);
    const id = (del.body as { operation: { id: string } }).operation.id;
    // A retryable destroy failure waits for its backoff: dispatch the retry, up to three times.
    let finished = await runUntil(id, ['succeeded', 'failed', 'outcome_unknown', 'retry_wait']);
    for (let retry = 0; retry < 3 && finished.status === 'retry_wait'; retry += 1) {
      await retryNow(id);
      finished = await runUntil(id, ['succeeded', 'failed', 'outcome_unknown', 'retry_wait']);
    }
    return finished;
  }

  /** Every organization this file creates, for the scoped sweep. */
  const orgIds = [t.org.id];

  return {
    lc,
    t,
    r,
    db,
    h: h2,
    /** The worker deps, for the orphan scan and clock control. */
    deps: h2.deps,
    clock: h2.clock,
    docker,
    orgIds,
    localTarget,
    specId,
    op,
    planOf,
    envOf,
    planned,
    approve,
    runUntil,
    destroy,
    retryNow,
    startWorker,
    stopWorkers,
    async close(): Promise<void> {
      await stopWorkers();
      await sweepScope(docker.dockerHost, orgIds);
      await h2.close();
      await r.close();
    },
  };
}

export type Local = Awaited<ReturnType<typeof setupLocal>>;
