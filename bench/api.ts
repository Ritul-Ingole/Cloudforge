// BM-002 API read latency. Run: pnpm bench:api
// Own database (cloudforge_bench), own queues and API on port 4200, with RATE_LIMIT_ENABLED=false (the rate
// limiter would turn the load into 429 responses). The seed is 50 environments and 500 operations in the acme
// organization. Load: 10 concurrent requests in flight for 60 s per run, alternating GET /environments (first 50)
// and GET /environments/{id} over the 50 environments. Three measured runs. Any non-200 response makes that run
// invalid; it stays in the output and the counts.
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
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
} from './stack.js';

const CONNECTIONS = 10;
const RUN_MS = 60_000;
const RUNS = 3;
const ENVIRONMENTS = 50;
const OPERATIONS = 500;
const BASE = `http://localhost:${String(API_PORT)}`;
const SPEC_YAML = `apiVersion: cloudforge.dev/v1\nkind: EnvironmentSpec\nmetadata:\n  name: bench\n`;

type Seeded = { orgId: string; envIds: string[] };

async function scalar(db: Db, sql: string, params: unknown[]): Promise<string> {
  const rows = await db.raw.query<Record<string, string>>(sql, params);
  const first = rows[0];
  if (first === undefined) throw new Error(`seed lookup returned no row: ${sql}`);
  return Object.values(first)[0] as string;
}

/** Inserts 50 environments (each with a spec, a revision) and 500 operations in the acme organization. */
async function seed(db: Db): Promise<Seeded> {
  const orgId = await scalar(db, `SELECT id FROM organizations WHERE slug = $1`, ['acme']);
  const projectId = await scalar(
    db,
    `SELECT id FROM projects WHERE organization_id = $1 AND slug = 'notes'`,
    [orgId],
  );
  const targetId = await scalar(
    db,
    `SELECT id FROM deployment_targets WHERE organization_id = $1 AND name = 'sim'`,
    [orgId],
  );
  const digest = createHash('sha256').update(SPEC_YAML).digest('hex');
  const envIds: string[] = [];
  for (let i = 0; i < ENVIRONMENTS; i += 1) {
    const specId = randomUUID();
    const envId = randomUUID();
    const name = `bench-env-${String(i).padStart(2, '0')}`;
    await db.raw.query(
      `INSERT INTO environment_specs (id, organization_id, project_id, name, latest_revision, created_at, updated_at) VALUES ($1,$2,$3,$4,1, now(), now())`,
      [specId, orgId, projectId, name],
    );
    await db.raw.query(
      `INSERT INTO spec_revisions (id, organization_id, spec_id, revision, source, content_yaml, normalized, spec_digest, schema_version)
       VALUES ($1,$2,$3,1,'manual',$4,'{}'::jsonb,$5,'cloudforge.dev/v1')`,
      [randomUUID(), orgId, specId, SPEC_YAML, digest],
    );
    await db.raw.query(
      `INSERT INTO environments (id, organization_id, project_id, target_id, spec_id, name, name_key, status, ref_type,
         ref_name, ttl_hours, expires_at, endpoints, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$6,'ready','branch','main',4, now() + interval '4 hours', '[]'::jsonb, now(), now())`,
      [envId, orgId, projectId, targetId, specId, name],
    );
    envIds.push(envId);
  }
  for (let i = 0; i < OPERATIONS; i += 1) {
    const at = new Date(Date.now() - i * 60_000).toISOString();
    await db.raw.query(
      `INSERT INTO operations (id, organization_id, type, status, environment_id, project_id, requested_by,
         attempt_count, max_attempts, fencing_token, correlation_id, created_at, started_at, finished_at, updated_at)
       VALUES ($1,$2,'prepare','succeeded',$3,$4,'system:bench',1,3,0,$5,$6,$6,$6,$6)`,
      [randomUUID(), orgId, envIds[i % envIds.length], projectId, randomUUID(), at],
    );
  }
  return { orgId, envIds };
}

type Sample = { kind: 'list' | 'detail'; status: number; ms: number };

async function loadRun(cookie: string, orgId: string, envIds: string[]): Promise<Sample[]> {
  const deadline = Date.now() + RUN_MS;
  const samples: Sample[] = [];
  const worker = async (w: number): Promise<void> => {
    let turn = w;
    while (Date.now() < deadline) {
      const list = turn % 2 === 0;
      const url = list
        ? `${BASE}/v1/orgs/${orgId}/environments?limit=50`
        : `${BASE}/v1/orgs/${orgId}/environments/${envIds[turn % envIds.length] ?? ''}`;
      turn += 1;
      const start = performance.now();
      try {
        const res = await fetch(url, { headers: { cookie, accept: 'application/json' } });
        await res.arrayBuffer();
        samples.push({ kind: list ? 'list' : 'detail', status: res.status, ms: performance.now() - start });
      } catch {
        samples.push({ kind: list ? 'list' : 'detail', status: 0, ms: performance.now() - start });
      }
    }
  };
  await Promise.all(Array.from({ length: CONNECTIONS }, (_, w) => worker(w)));
  return samples;
}

function describeRun(samples: Sample[]) {
  const byKind = (kind: Sample['kind']) => samples.filter((s) => s.kind === kind);
  const statusCounts: Record<string, number> = {};
  for (const s of samples) statusCounts[String(s.status)] = (statusCounts[String(s.status)] ?? 0) + 1;
  const valid = samples.every((s) => s.status === 200);
  return {
    valid,
    requests: samples.length,
    requestsPerSecond: Number((samples.length / (RUN_MS / 1000)).toFixed(1)),
    statusCounts,
    list: summarize(byKind('list').map((s) => s.ms)),
    detail: summarize(byKind('detail').map((s) => s.ms)),
  };
}

async function main(): Promise<number> {
  const stack = benchStack({ rateLimit: false });
  if (await portInUse(API_PORT)) throw new Error(`port ${String(API_PORT)} is in use; stop it and try again`);
  if ((await runToEnd(process.execPath, [path.join(ROOT, 'scripts/infra.mjs'), 'up'], stack.env)) !== 0)
    throw new Error('infra:up failed; is Docker running?');
  await resetBenchDatabase(stack);
  await prepareQueues(stack.endpoint);

  const db = createDb({ url: stack.databaseUrl, poolSize: 5 });
  let seeded: Seeded;
  try {
    seeded = await seed(db);
  } finally {
    await db.close();
  }
  say(`seeded ${String(ENVIRONMENTS)} environments and ${String(OPERATIONS)} operations`);

  startService('api', [TSX, 'apps/api/src/main.ts'], stack.env);
  const runs: ReturnType<typeof describeRun>[] = [];
  try {
    await waitForUrl(`${BASE}/healthz`, 'benchmark API');
    const session = await devSession(BASE, 'alice@acme.test');
    for (let r = 1; r <= RUNS; r += 1) {
      say(`BM-002 run ${String(r)} of ${String(RUNS)}: ${String(CONNECTIONS)} connections for 60 s`);
      const run = describeRun(await loadRun(session.cookie, seeded.orgId, seeded.envIds));
      runs.push(run);
      say(
        `  valid ${String(run.valid)}, requests ${String(run.requests)}, list median ${fmt(run.list.median)} ms, detail median ${fmt(run.detail.median)} ms`,
      );
    }
  } finally {
    await stopServices();
  }

  const allValid = runs.every((r) => r.valid);
  const result = {
    benchmark: 'BM-002',
    date: utcDate(),
    code: codeVersion(),
    machine: machineInfo(),
    stack: {
      database: 'cloudforge_bench (migrated and demo-seeded, then 50 environments and 500 operations added)',
      apiPort: API_PORT,
      rateLimitEnabled: false,
      queues: 'cloudforge-bench-* (not used by this benchmark)',
    },
    method: `${String(CONNECTIONS)} concurrent requests in flight, ${String(RUN_MS / 1000)} s per run, ${String(RUNS)} runs, alternating GET /environments?limit=50 and GET /environments/{id}`,
    runs,
    allRunsValid: allValid,
  };
  const file = writeResult(`${utcDate()}-api.json`, result);
  say(`wrote ${file}`);
  say(`all runs valid (every response 200): ${String(allValid)}`);
  return allValid ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`[bench] BM-002 failed: ${err instanceof Error ? err.message : 'unknown error'}\n`);
    process.exitCode = 1;
  },
);
