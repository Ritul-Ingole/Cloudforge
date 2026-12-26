import { createFakeClock, createLogger, newId } from '@cloudforge/core';
import type { Telemetry } from '@cloudforge/core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createAnalysisRunService,
  createEnvironmentIntentService,
  createSecretMaterializer,
  createTransitionService,
} from '@cloudforge/application';
import { createDb, createSecretBox } from '@cloudforge/db';
import type { Db, OperationRow } from '@cloudforge/db';
import { createProvisionerRegistry } from '@cloudforge/provisioner';
import { createMemoryQueue } from '@cloudforge/queue';
import { createTestDatabase, seedEnvironment, seedGithubOrg, waitFor } from '@cloudforge/test-utils';
import type { TestDatabase } from '@cloudforge/test-utils';
import { createRepoSourceFactory } from '../src/adapters/repo-provider.js';
import { DEFAULT_TIMING } from '../src/deps.js';
import type { WorkerDeps, WorkerTiming } from '../src/deps.js';

export type Sample = { name: string; value: number; labels: Record<string, string> | undefined };

/**
 * A `Telemetry` that keeps every metric sample and span name in memory, so a test can assert what the worker
 * recorded without starting the OpenTelemetry SDK.
 */
export function recordingTelemetry() {
  const samples: Sample[] = [];
  const spans: string[] = [];
  const telemetry: Telemetry = {
    withSpan: (name, _attrs, fn) => {
      spans.push(name);
      return fn({ setAttribute: () => undefined });
    },
    traceparent: () => null,
    record: (name, value, labels) => {
      samples.push({ name, value, labels });
    },
  };
  const matches = (s: Sample, name: string, labels?: Record<string, string>): boolean =>
    s.name === name && Object.entries(labels ?? {}).every(([k, v]) => s.labels?.[k] === v);
  return {
    telemetry,
    samples,
    spans,
    /** The sum of the samples of `name` whose labels include `labels`. */
    sum: (name: string, labels?: Record<string, string>) =>
      samples.filter((s) => matches(s, name, labels)).reduce((a, s) => a + s.value, 0),
    /** The most recent sample of `name` whose labels include `labels`, or undefined. */
    last: (name: string, labels?: Record<string, string>) =>
      samples.filter((s) => matches(s, name, labels)).at(-1)?.value,
    clear() {
      samples.length = 0;
      spans.length = 0;
    },
  };
}

/** The key the test materializer seals generated secrets with. */
export const TEST_SECRET_BOX = createSecretBox(Buffer.alloc(32, 7), 1);

/** Timers short enough that no test waits long. */
export const FAST_TIMING: WorkerTiming = {
  heartbeatMs: 40,
  idleDelayMs: 10,
  receiveWaitSeconds: 0,
  forcedSettleMs: 300,
  electionRetryMs: 100,
};

export type Harness = Awaited<ReturnType<typeof createHarness>>;

/**
 * `shared` lets a test run the worker on a database another harness created (the API test harness);
 * that harness then owns the database and its pool, and `close()` here only drops this one's own.
 */
export async function createHarness(
  timing: Partial<WorkerTiming> = {},
  shared?: { td: TestDatabase; db: Db },
) {
  const td = shared?.td ?? (await createTestDatabase());
  const db = shared?.db ?? createDb({ url: td.url, poolSize: 8 });
  // The fake clock starts at the real time, because the database clock decides leases.
  const clock = createFakeClock(new Date());
  const logger = createLogger({ service: 'script', level: 'silent' });
  const ids = { newId };
  let queue = createMemoryQueue();
  const recorder = recordingTelemetry();
  const deps: WorkerDeps = {
    db,
    databaseUrl: td.url,
    clock,
    logger,
    ids,
    workerId: 'test-worker:1:aaaaaa',
    queue,
    services: {
      transitions: createTransitionService({ db, clock, logger, ids }),
      environmentIntents: createEnvironmentIntentService({ db, clock, logger, ids }),
      analyses: createAnalysisRunService({ db, clock }),
      secrets: createSecretMaterializer({ db, box: TEST_SECRET_BOX, keyVersion: 1 }),
      withTransaction: (fn) => db.withTransaction(fn),
    },
    // Fixtures only; tests that need GitHub replace `deps.sources`.
    sources: createRepoSourceFactory({
      db,
      fixturesDir: path.resolve(import.meta.dirname, '../../../fixtures/repos'),
      github: null,
      workDir: path.resolve(import.meta.dirname, '../../../.cloudforge/test-work'),
    }),
    adapters: createProvisionerRegistry(),
    dataDir: mkdtempSync(path.join(tmpdir(), 'cf-data-')),
    planExecutionTtlHours: 24,
    concurrency: 2,
    timing: { ...DEFAULT_TIMING, ...FAST_TIMING, ...timing },
    telemetry: recorder.telemetry,
    random: () => 1, // the longest jitter: a retry waits the full delay
  };

  async function seedOperation(
    o: {
      type?: OperationRow['type'];
      status?: OperationRow['status'];
      maxAttempts?: number;
      attemptCount?: number;
      nextAttemptAt?: Date;
    } = {},
  ) {
    const org = await seedGithubOrg(td.db);
    const env = await seedEnvironment(td.db, org, { refType: 'branch', refName: 'main', status: 'pending' });
    const operationId = newId();
    const correlationId = newId();
    await td.db.operation.create({
      data: {
        id: operationId,
        organizationId: org.organizationId,
        type: o.type ?? 'apply',
        status: o.status ?? 'queued',
        environmentId: env.id,
        projectId: org.projectId,
        requestedBy: 'system:test',
        maxAttempts: o.maxAttempts ?? 3,
        attemptCount: o.attemptCount ?? 0,
        nextAttemptAt: o.nextAttemptAt ?? null,
        correlationId,
      },
    });
    await td.db.environment.update({ where: { id: env.id }, data: { activeOperationId: operationId } });
    return { organizationId: org.organizationId, environmentId: env.id, operationId, correlationId };
  }

  const messageBody = (s: { organizationId: string; operationId: string; correlationId: string }): string =>
    JSON.stringify({
      messageType: 'operation.execute',
      schemaVersion: 1,
      operationId: s.operationId,
      organizationId: s.organizationId,
      correlationId: s.correlationId,
    });

  const harness = {
    td,
    db,
    clock,
    queue,
    deps,
    /** What the worker recorded through `deps.telemetry`. */
    recorder,
    /** A new empty queue for the next test. */
    resetQueue() {
      queue = createMemoryQueue();
      deps.queue = queue;
      harness.queue = queue;
      return queue;
    },
    seedOperation,
    messageBody,
    operation: (id: string) => td.db.operation.findUniqueOrThrow({ where: { id } }),
    attempts: (operationId: string) =>
      td.db.operationAttempt.findMany({ where: { operationId }, orderBy: { attemptNumber: 'asc' } }),
    events: (operationId: string, type: string) =>
      td.db.domainEvent.findMany({ where: { subjectId: operationId, type } }),
    outbox: (operationId: string) =>
      td.db.outboxMessage.findMany({ where: { payload: { path: ['operationId'], equals: operationId } } }),
    environment: (id: string) => td.db.environment.findUniqueOrThrow({ where: { id } }),
    async close() {
      if (shared !== undefined) return;
      await db.close();
      await td.drop();
    },
  };
  return harness;
}

/** Waits until `read` returns true (bounded; no fixed sleeps). */
export function until(read: () => Promise<boolean>, timeoutMs = 5000): Promise<true> {
  return waitFor(async () => ((await read()) ? (true as const) : undefined), { timeoutMs, intervalMs: 20 });
}

/** True when the memory queue holds nothing: every message was deleted. */
export function drained(queue: {
  inspect(): { visible: number; inFlight: number; delayed: number };
}): boolean {
  const s = queue.inspect();
  return s.visible === 0 && s.inFlight === 0 && s.delayed === 0;
}
