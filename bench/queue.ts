// BM-006 queue throughput. Run: pnpm bench:queue
// Own database (cloudforge_bench), own queues (cloudforge-bench-*), API on port 4200. Per run: reset the database
// and queues, enqueue 200 analyze operations on the fixture project (POST .../analyses through the API), stop the
// API, start 1 or 2 worker processes (WORKER_ROLES=consumer,relay), and wait until every operation is terminal.
// Three runs per worker count. Throughput = succeeded operations divided by the minutes from the first start to
// the last finish. Queue-to-start = startedAt − createdAt. Failed or unfinished operations stay in the counts.
import path from 'node:path';
import { createDb } from '@cloudforge/db';
import type { Db } from '@cloudforge/db';
import { ROOT, codeVersion, fmt, machineInfo, say, summarize, utcDate, writeResult } from './lib.js';
import {
  API_PORT,
  TSX,
  benchStack,
  devSession,
  portInUse,
  prepareQueues,
  resetBenchDatabase,
  runToEnd,
  startService,
  stopServices,
  waitForUrl,
  type Stack,
} from './stack.js';

const OPERATIONS = 200;
const RUNS_PER_CONFIG = 3;
const WORKER_COUNTS = [1, 2];
// A receive long-poll lasts up to 20 s (ReceiveMessageWaitTimeSeconds). A client killed mid-poll can take the next
// message with it, so the next run waits longer than that after the previous run's workers stopped.
const SETTLE_MS = 25_000;
// Any operation that waits longer than this stops the whole benchmark; no more waits are added.
const MAX_QUEUE_WAIT_MS = 30_000;
const DRAIN_TIMEOUT_MS = 15 * 60_000;
const BASE = `http://localhost:${String(API_PORT)}`;
const ORIGIN = 'http://localhost:3200';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function scalar(db: Db, sql: string, params: unknown[]): Promise<string> {
  const rows = await db.raw.query<Record<string, string>>(sql, params);
  const first = rows[0];
  if (first === undefined) throw new Error(`lookup returned no row: ${sql}`);
  return Object.values(first)[0] as string;
}

/** Enqueues the analyses through the API, one request at a time. Returns the operation ids. */
async function enqueue(cookie: string, csrf: string, orgId: string, projectId: string): Promise<string[]> {
  const ids: string[] = [];
  const url = `${BASE}/v1/orgs/${orgId}/projects/${projectId}/analyses`;
  for (let i = 0; i < OPERATIONS; i += 1) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        cookie,
        origin: ORIGIN,
        'x-csrf-token': csrf,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: '{}',
    });
    const body = (await res.json()) as { operation?: { id: string } };
    if (res.status !== 202 || body.operation === undefined) {
      throw new Error(`analysis ${String(i + 1)} returned HTTP ${String(res.status)}`);
    }
    ids.push(body.operation.id);
  }
  return ids;
}

type OpRow = {
  status: string;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
};

async function drain(db: Db, orgId: string): Promise<{ rows: OpRow[]; timedOut: boolean }> {
  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  for (;;) {
    const rows = await db.raw.query<OpRow>(
      `SELECT status, created_at, started_at, finished_at FROM operations WHERE organization_id = $1 AND type = 'analyze'`,
      [orgId],
    );
    const open = rows.filter((r) =>
      ['queued', 'running', 'retry_wait', 'cancel_requested'].includes(r.status),
    );
    if (open.length === 0) return { rows, timedOut: false };
    if (Date.now() > deadline) return { rows, timedOut: true };
    await sleep(1000);
  }
}

type RunResult = {
  workers: number;
  run: number;
  operations: number;
  statusCounts: Record<string, number>;
  timedOut: boolean;
  throughputPerMinute: number;
  windowSeconds: number;
  queueToStartMs: ReturnType<typeof summarize>;
};

async function oneRun(
  stack: Stack,
  workers: number,
  run: number,
  afterPrevious: boolean,
): Promise<RunResult> {
  await stopServices();
  if (afterPrevious) {
    say(`waiting ${String(SETTLE_MS / 1000)} s after the previous run's workers stopped`);
    await sleep(SETTLE_MS);
  }
  await resetBenchDatabase(stack);
  await prepareQueues(stack.endpoint);

  startService(`api-w${String(workers)}-r${String(run)}`, [TSX, 'apps/api/src/main.ts'], stack.env);
  let orgId: string;
  let projectId: string;
  let csrf: string;
  let cookie: string;
  try {
    await waitForUrl(`${BASE}/healthz`, 'benchmark API');
    const session = await devSession(BASE, 'alice@acme.test');
    cookie = session.cookie;
    csrf = session.csrf;
    const db = createDb({ url: stack.databaseUrl, poolSize: 3 });
    try {
      orgId = await scalar(db, `SELECT id FROM organizations WHERE slug = 'acme'`, []);
      projectId = await scalar(db, `SELECT id FROM projects WHERE organization_id = $1 AND slug = 'notes'`, [
        orgId,
      ]);
      say(
        `run ${String(run)} (${String(workers)} worker${workers > 1 ? 's' : ''}): enqueueing ${String(OPERATIONS)} analyses`,
      );
      await enqueue(cookie, csrf, orgId, projectId);
    } finally {
      await db.close();
    }
  } finally {
    await stopServices();
  }

  for (let w = 1; w <= workers; w += 1) {
    startService(
      `worker-w${String(workers)}-r${String(run)}-${String(w)}`,
      [TSX, 'apps/worker/src/main.ts'],
      stack.env,
    );
  }
  const db = createDb({ url: stack.databaseUrl, poolSize: 3 });
  let drained: { rows: OpRow[]; timedOut: boolean };
  try {
    drained = await drain(db, orgId);
  } finally {
    await db.close();
    await stopServices();
  }

  const { rows, timedOut } = drained;
  const statusCounts: Record<string, number> = {};
  for (const r of rows) statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
  const succeeded = rows.filter((r) => r.status === 'succeeded' && r.started_at && r.finished_at);
  const firstStart = Math.min(
    ...rows.filter((r) => r.started_at).map((r) => new Date(r.started_at as Date).getTime()),
  );
  const lastFinish = Math.max(
    ...rows.filter((r) => r.finished_at).map((r) => new Date(r.finished_at as Date).getTime()),
  );
  const windowSeconds =
    Number.isFinite(firstStart) && lastFinish > firstStart ? (lastFinish - firstStart) / 1000 : Number.NaN;
  const throughputPerMinute = Number.isFinite(windowSeconds)
    ? succeeded.length / (windowSeconds / 60)
    : Number.NaN;
  const queueToStart = rows
    .filter((r) => r.started_at)
    .map((r) => new Date(r.started_at as Date).getTime() - new Date(r.created_at).getTime());
  const result: RunResult = {
    workers,
    run,
    operations: rows.length,
    statusCounts,
    timedOut,
    throughputPerMinute,
    windowSeconds,
    queueToStartMs: summarize(queueToStart),
  };
  say(
    `  ${JSON.stringify(statusCounts)}, ${fmt(throughputPerMinute)} succeeded/min, queue-to-start p95 ${fmt(result.queueToStartMs.p95)} ms${timedOut ? ', TIMED OUT' : ''}`,
  );
  return result;
}

async function main(): Promise<number> {
  const stack = benchStack({ rateLimit: false });
  if (await portInUse(API_PORT)) throw new Error(`port ${String(API_PORT)} is in use; stop it and try again`);
  if ((await runToEnd(process.execPath, [path.join(ROOT, 'scripts/infra.mjs'), 'up'], stack.env)) !== 0)
    throw new Error('infra:up failed; is Docker running?');

  const runs: RunResult[] = [];
  let stoppedEarly = false;
  outer: for (const workers of WORKER_COUNTS) {
    for (let run = 1; run <= RUNS_PER_CONFIG; run += 1) {
      const result = await oneRun(stack, workers, run, runs.length > 0);
      runs.push(result);
      if (result.queueToStartMs.max > MAX_QUEUE_WAIT_MS || result.timedOut) {
        stoppedEarly = true;
        say(
          `stopping: an operation waited ${fmt(result.queueToStartMs.max)} ms (limit ${String(MAX_QUEUE_WAIT_MS)} ms)`,
        );
        break outer;
      }
    }
  }
  const invalid = runs.filter((r) => r.timedOut || (r.statusCounts.succeeded ?? 0) !== OPERATIONS);
  const result = {
    benchmark: 'BM-006',
    date: utcDate(),
    code: codeVersion(),
    machine: machineInfo(),
    stack: {
      database: 'cloudforge_bench, reset before every run and demo-seeded',
      queues: 'cloudforge-bench-operations and its DLQ, purged before every run',
      apiPort: API_PORT,
      rateLimitEnabled: false,
      workerConcurrency: 2,
    },
    method: `${String(OPERATIONS)} analyze operations on the demo-notes fixture per run, enqueued through the API, then 1 or 2 worker processes; ${String(RUNS_PER_CONFIG)} runs per worker count. Each run after the first waits ${String(SETTLE_MS / 1000)} s after the previous run's workers stopped, longer than the 20 s receive wait, so no killed long-poll takes a new message. Throughput = succeeded operations / minutes from the first start to the last finish (windowSeconds per run).`,
    stoppedEarly,
    runs,
    runsNotAllSucceeded: invalid.length,
  };
  const file = writeResult(`${utcDate()}-queue.json`, result);
  say(`wrote ${file}`);
  say(`runs where not every operation succeeded: ${String(invalid.length)}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`[bench] BM-006 failed: ${err instanceof Error ? err.message : 'unknown error'}\n`);
    process.exitCode = 1;
  },
);
