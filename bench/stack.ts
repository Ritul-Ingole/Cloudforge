// A benchmark stack of its own: database cloudforge_bench, queues cloudforge-bench-*, API on port 4200.
// Same isolation as scripts/e2e.mjs. The dev database and the dev worker are never touched.
// Node built-ins plus tsx, with explicit child environments and shell:false.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { ROOT, say } from './lib.js';

export const BENCH_DATABASE = 'cloudforge_bench';
export const API_PORT = 4200;
export const BENCH_QUEUE = 'cloudforge-bench-operations';
export const BENCH_DLQ = 'cloudforge-bench-operations-dlq';
const DATA_DIR = path.join(ROOT, '.cloudforge/bench-data');
const LOGS = path.join(ROOT, '.cloudforge/logs');
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const HOST_OVERRIDES = ['host', 'hostaddr', 'service', 'servicefile'];
const DB_PACKAGE = path.join(ROOT, 'packages/db');
const isWindows = process.platform === 'win32';

export const requireRoot = createRequire(path.join(ROOT, 'package.json'));
export const TSX = requireRoot.resolve('tsx/cli');
export const PRISMA = createRequire(path.join(DB_PACKAGE, 'package.json')).resolve('prisma/build/index.js');

export function readDotEnv(): Record<string, string | undefined> {
  const file = path.join(ROOT, '.env');
  if (!existsSync(file)) throw new Error('.env is missing: copy .env.example to .env in the repository root');
  return parseEnv(readFileSync(file, 'utf8'));
}

/** The dev DATABASE_URL with only the database name replaced. Refuses anything that is not local. */
export function benchDatabaseUrl(raw: string | undefined): string {
  if (!raw || !URL.canParse(raw)) throw new Error('DATABASE_URL in .env is not a valid URL');
  const url = new URL(raw);
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:')
    throw new Error('DATABASE_URL must be postgresql://');
  if (!LOCAL_HOSTS.has(url.hostname))
    throw new Error(`refusing host "${url.hostname}": the benchmark stack is local only`);
  const override = HOST_OVERRIDES.find((name) => url.searchParams.has(name));
  if (override !== undefined) throw new Error(`refusing a DATABASE_URL with the "${override}" parameter`);
  url.pathname = `/${BENCH_DATABASE}`;
  return url.toString();
}

export const queueUrl = (endpoint: string, name: string): string =>
  `${endpoint.replace(/\/$/, '')}/000000000000/${name}`;

export type Stack = {
  env: Record<string, string>;
  endpoint: string;
  databaseUrl: string;
};

/** The environment every benchmark child gets. Nothing is inherited from .env except the listed keys. */
export function benchStack(opts: { rateLimit: boolean }): Stack {
  const dot = readDotEnv();
  const databaseUrl = benchDatabaseUrl(dot.DATABASE_URL);
  const endpoint = dot.QUEUE_ENDPOINT ?? 'http://localhost:9324';
  const env: Record<string, string> = {
    // eslint-disable-next-line no-restricted-properties -- CF-081: the child processes need PATH, as in e2e.mjs
    PATH: process.env.PATH ?? '',
    // eslint-disable-next-line no-restricted-properties -- CF-081: the child processes need HOME, as in e2e.mjs
    HOME: process.env.HOME ?? '',
    NODE_ENV: 'development',
    LOG_LEVEL: 'warn',
    DATABASE_URL: databaseUrl,
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
    CHECKPOINT_DISABLE: '1',
    SECRETS_ENCRYPTION_KEY: dot.SECRETS_ENCRYPTION_KEY ?? '',
    SESSION_SECRET: dot.SESSION_SECRET ?? '',
    API_KEY_PEPPER: dot.API_KEY_PEPPER ?? '',
    QUEUE_REGION: dot.QUEUE_REGION ?? 'ap-south-1',
    CF_DATA_DIR: DATA_DIR,
    API_PORT: String(API_PORT),
    API_PUBLIC_URL: `http://localhost:${String(API_PORT)}`,
    WEB_ORIGIN: 'http://localhost:3200',
    COOKIE_SECURE: 'false',
    AUTH_DEV_LOGIN_ENABLED: 'true',
    FIXTURE_REPOS_ENABLED: 'true',
    FIXTURE_REPOS_DIR: path.join(ROOT, 'fixtures/repos'),
    LOCAL_DOCKER_ENABLED: 'false',
    GITHUB_APP_ENABLED: 'false',
    AI_PROVIDER: 'mock',
    AI_LIVE_CALLS_ENABLED: 'false',
    SIMULATOR_FAULTS_ENABLED: 'false',
    RATE_LIMIT_ENABLED: opts.rateLimit ? 'true' : 'false',
    QUEUE_ENDPOINT: endpoint,
    QUEUE_URL_OPERATIONS: queueUrl(endpoint, BENCH_QUEUE),
    QUEUE_URL_OPERATIONS_DLQ: queueUrl(endpoint, BENCH_DLQ),
    WORKER_ROLES: 'consumer,relay',
    WORKER_CONCURRENCY: '2',
    TERRAFORM_BIN: 'terraform',
    CF_AWS_LIVE_ENABLED: 'false',
    AWS_ALLOWED_ACCOUNT_IDS: '',
    AWS_ALLOWED_REGIONS: 'ap-south-1',
  };
  return { env, endpoint, databaseUrl };
}

export function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      resolve(false);
    });
  });
}

const sleep = (ms: number) =>
  new Promise<void>((r) => {
    setTimeout(r, ms);
  });

/** Runs a command to completion and returns its exit code. Output goes to the given log file. */
export function runToEnd(
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd = ROOT,
): Promise<number> {
  return new Promise((resolve) => {
    const out = openSync(path.join(LOGS, 'bench-last-command.log'), 'a');
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ['ignore', out, out],
      detached: !isWindows,
    });
    child.on('error', () => {
      resolve(127);
    });
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
  });
}

const running = new Set<ChildProcess>();

/** Starts a long-running service in its own process group, logging to .cloudforge/logs/bench-<name>.log. */
export function startService(
  name: string,
  args: string[],
  env: Record<string, string>,
  cwd = ROOT,
): ChildProcess {
  mkdirSync(LOGS, { recursive: true });
  const out = openSync(path.join(LOGS, `bench-${name}.log`), 'w');
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    shell: false,
    stdio: ['ignore', out, out],
    detached: !isWindows,
  });
  running.add(child);
  child.on('exit', () => running.delete(child));
  say(`started ${name} (pid ${String(child.pid)})`);
  return child;
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  try {
    if (isWindows) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

/** Stops every service group: SIGTERM, then SIGKILL after 10 s. */
export async function stopServices(): Promise<void> {
  for (const child of [...running]) killGroup(child, 'SIGTERM');
  const deadline = Date.now() + 10_000;
  while (running.size > 0 && Date.now() < deadline) await sleep(200);
  for (const child of [...running]) killGroup(child, 'SIGKILL');
  while (running.size > 0 && Date.now() < deadline + 5000) await sleep(200);
  if (running.size > 0) throw new Error('some benchmark services did not stop');
}

export async function waitForUrl(url: string, label: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await sleep(300);
  }
  throw new Error(`${label} did not answer within ${String(timeoutMs / 1000)} s`);
}

async function sqs(endpoint: string, params: Record<string, string>): Promise<void> {
  const body = new URLSearchParams({ Version: '2012-11-05', ...params });
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`ElasticMQ ${params.Action ?? ''} failed (${String(res.status)})`);
  await res.text();
}

/** The benchmark queues with the dev attributes (infra/local/elasticmq.conf), emptied before every run. */
export async function prepareQueues(endpoint: string): Promise<void> {
  const attrs = {
    'Attribute.1.Name': 'VisibilityTimeout',
    'Attribute.1.Value': '60',
    'Attribute.2.Name': 'ReceiveMessageWaitTimeSeconds',
    'Attribute.2.Value': '20',
  };
  await sqs(endpoint, { Action: 'CreateQueue', QueueName: BENCH_DLQ, ...attrs });
  await sqs(endpoint, {
    Action: 'CreateQueue',
    QueueName: BENCH_QUEUE,
    ...attrs,
    'Attribute.3.Name': 'RedrivePolicy',
    'Attribute.3.Value': JSON.stringify({
      deadLetterTargetArn: `arn:aws:sqs:ap-south-1:000000000000:${BENCH_DLQ}`,
      maxReceiveCount: '5',
    }),
  });
  for (const name of [BENCH_QUEUE, BENCH_DLQ]) await sqs(queueUrl(endpoint, name), { Action: 'PurgeQueue' });
}

/** Recreates cloudforge_bench from the migrations, seeds the demo organization and empties the data dir. */
export async function resetBenchDatabase(stack: Stack): Promise<void> {
  const env = { ...stack.env, PRISMA_HIDE_UPDATE_MESSAGE: '1' };
  say(`resetting ${BENCH_DATABASE} (the dev database is not touched)`);
  if ((await runToEnd(process.execPath, [PRISMA, 'migrate', 'reset', '--force'], env, DB_PACKAGE)) !== 0)
    throw new Error('migrate reset failed; see .cloudforge/logs/bench-last-command.log');
  if ((await runToEnd(process.execPath, [TSX, path.join(DB_PACKAGE, 'prisma/seed.ts'), '--demo'], env)) !== 0)
    throw new Error('demo seed failed');
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
}

/** Session for the API: dev login, then the cookie and CSRF token. Never printed. */
export async function devSession(base: string, email: string): Promise<{ cookie: string; csrf: string }> {
  const res = await fetch(`${base}/v1/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  if (!res.ok) throw new Error(`dev login failed with HTTP ${String(res.status)}`);
  const pair = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .find((c) => c?.includes('='));
  if (!pair) throw new Error('dev login returned no session cookie');
  const body = (await res.json()) as { csrfToken: string };
  return { cookie: pair, csrf: body.csrfToken };
}
