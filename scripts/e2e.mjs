#!/usr/bin/env node
// Runs the Playwright journeys against a separate local stack: node scripts/e2e.mjs [playwright args]
//
// Order: free ports → infra:up → reset database "cloudforge_e2e" (never the dev database) → migrate and seed
// --demo → e2e queues → own simulator data directory → build the web app for port 4100 → start API (4100),
// worker and web (3100) → wait for health → playwright test → stop everything (always) → exit with
// Playwright's code. Node built-ins only. Every child gets an explicit environment (no inherited dev values)
// and runs with argv and shell:false in its own process group, so teardown kills the whole group.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DB_PACKAGE = path.join(ROOT, 'packages/db');
const WEB = path.join(ROOT, 'apps/web');
const LOGS = path.join(ROOT, '.cloudforge/logs');
const E2E_DATABASE = 'cloudforge_e2e';
const DATA_DIR = path.join(ROOT, '.cloudforge/e2e-data');
const API_PORT = 4100;
const WEB_PORT = 3100;
// A dev web server on 3000 shares apps/web/.next with the build below.
const MUST_BE_FREE = [API_PORT, WEB_PORT, 3000];
const QUEUE = 'cloudforge-e2e-operations';
const DLQ = 'cloudforge-e2e-operations-dlq';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const HOST_OVERRIDES = ['host', 'hostaddr', 'service', 'servicefile'];
const HEALTH_TIMEOUT_MS = 120_000;
const isWindows = process.platform === 'win32';

const say = (text) => process.stdout.write(`[e2e] ${text}\n`);
const fail = (text) => {
  process.stderr.write(`[e2e] ${text}\n`);
};

// ---- Configuration -----------------------------------------------------------------------------

function readDotEnv() {
  const file = path.join(ROOT, '.env');
  if (!existsSync(file)) throw new Error('.env is missing: copy .env.example to .env in the repository root');
  return parseEnv(readFileSync(file, 'utf8'));
}

/** The e2e URL: the dev URL with only the database name replaced. Refuses anything that is not local. */
function e2eDatabaseUrl(raw) {
  if (!raw || !URL.canParse(raw)) throw new Error('DATABASE_URL in .env is not a valid URL');
  const url = new URL(raw);
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:')
    throw new Error('DATABASE_URL must be postgresql://');
  if (!LOCAL_HOSTS.has(url.hostname))
    throw new Error(`refusing host "${url.hostname}": the e2e stack is local only`);
  const override = HOST_OVERRIDES.find((name) => url.searchParams.has(name));
  if (override !== undefined) throw new Error(`refusing a DATABASE_URL with the "${override}" parameter`);
  url.pathname = `/${E2E_DATABASE}`;
  const name = decodeURIComponent(url.pathname.slice(1));
  if (name !== E2E_DATABASE) throw new Error('could not set the e2e database name');
  return url.toString();
}

function queueUrl(endpoint, name) {
  return `${endpoint.replace(/\/$/, '')}/000000000000/${name}`;
}

/** Only these keys are copied from .env; everything that differs for e2e is set explicitly below. */
const COPIED = [
  'SECRETS_ENCRYPTION_KEY',
  'SESSION_SECRET',
  'API_KEY_PEPPER',
  'QUEUE_ENDPOINT',
  'QUEUE_REGION',
];

function baseEnv(dotEnv, databaseUrl) {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    ...(isWindows ? { SystemRoot: process.env.SystemRoot ?? '', TEMP: process.env.TEMP ?? '' } : {}),
    NODE_ENV: 'development',
    LOG_LEVEL: 'info',
    DATABASE_URL: databaseUrl,
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
    CHECKPOINT_DISABLE: '1',
  };
  for (const key of COPIED) if (dotEnv[key] !== undefined) env[key] = dotEnv[key];
  return env;
}

function appEnv(base, endpoint) {
  return {
    ...base,
    CF_DATA_DIR: DATA_DIR,
    API_PORT: String(API_PORT),
    API_PUBLIC_URL: `http://localhost:${String(API_PORT)}`,
    WEB_ORIGIN: `http://localhost:${String(WEB_PORT)}`,
    COOKIE_SECURE: 'false',
    AUTH_DEV_LOGIN_ENABLED: 'true',
    FIXTURE_REPOS_ENABLED: 'true',
    FIXTURE_REPOS_DIR: path.join(ROOT, 'fixtures/repos'),
    LOCAL_DOCKER_ENABLED: 'false',
    GITHUB_APP_ENABLED: 'false',
    AI_PROVIDER: 'mock',
    AI_LIVE_CALLS_ENABLED: 'false',
    SIMULATOR_FAULTS_ENABLED: 'true',
    // Ten journeys sign in several times a minute; the limits stay on, only wider.
    RATE_LIMIT_MULTIPLIER: '20',
    QUEUE_ENDPOINT: endpoint,
    QUEUE_URL_OPERATIONS: queueUrl(endpoint, QUEUE),
    QUEUE_URL_OPERATIONS_DLQ: queueUrl(endpoint, DLQ),
    WORKER_ROLES: 'consumer,relay,scheduler,dispatcher',
    WORKER_CONCURRENCY: '2',
    TERRAFORM_BIN: 'terraform',
    CF_AWS_LIVE_ENABLED: 'false',
    AWS_ALLOWED_ACCOUNT_IDS: '',
    AWS_ALLOWED_REGIONS: 'ap-south-1',
  };
}

// ---- Processes -----------------------------------------------------------------------------------

const running = new Set();

/** Runs a command to completion; returns its exit code. Output goes to the console. */
function run(command, args, { cwd = ROOT, env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, shell: false, stdio: 'inherit', detached: !isWindows });
    running.add(child);
    child.on('error', () => {
      running.delete(child);
      resolve(127);
    });
    child.on('close', (code) => {
      running.delete(child);
      resolve(code ?? 1);
    });
  });
}

/** Starts a long-running service in its own process group, with output in .cloudforge/logs/e2e-<name>.log. */
async function start(name, command, args, { cwd = ROOT, env }) {
  const out = openSync(path.join(LOGS, `e2e-${name}.log`), 'w');
  const child = spawn(command, args, {
    cwd,
    env,
    shell: false,
    stdio: ['ignore', out, out],
    detached: !isWindows,
  });
  running.add(child);
  child.on('exit', (code, signal) => {
    running.delete(child);
    if (!stopping)
      fail(
        `${name} exited early (code ${String(code)}, signal ${String(signal)}); see .cloudforge/logs/e2e-${name}.log`,
      );
  });
  say(`started ${name} (pid ${String(child.pid)})`);
  return child;
}

let stopping = false;
function killGroup(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  try {
    if (isWindows) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

/** Stops every child group: SIGTERM, then SIGKILL for whatever is left after 10 s. */
async function stopAll() {
  stopping = true;
  const children = [...running];
  for (const child of children) killGroup(child, 'SIGTERM');
  const deadline = Date.now() + 10_000;
  while ([...running].length > 0 && Date.now() < deadline) await sleep(200);
  for (const child of [...running]) killGroup(child, 'SIGKILL');
  while ([...running].length > 0 && Date.now() < deadline + 5000) await sleep(200);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portInUse(port) {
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

async function waitFor(url, label) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        say(`${label} is up`);
        return;
      }
    } catch {
      // Not yet listening.
    }
    await sleep(500);
  }
  throw new Error(`${label} did not answer within ${String(HEALTH_TIMEOUT_MS / 1000)} s`);
}

// ---- Queues --------------------------------------------------------------------------------------

async function sqs(endpoint, params) {
  const body = new URLSearchParams({ Version: '2012-11-05', ...params });
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ElasticMQ ${params.Action} failed (${String(res.status)})`);
  return text;
}

/** The e2e queues with the attributes of the dev queues (infra/local/elasticmq.conf), emptied for this run. */
async function prepareQueues(endpoint) {
  await sqs(endpoint, {
    Action: 'CreateQueue',
    QueueName: DLQ,
    'Attribute.1.Name': 'VisibilityTimeout',
    'Attribute.1.Value': '60',
    'Attribute.2.Name': 'ReceiveMessageWaitTimeSeconds',
    'Attribute.2.Value': '20',
  });
  await sqs(endpoint, {
    Action: 'CreateQueue',
    QueueName: QUEUE,
    'Attribute.1.Name': 'VisibilityTimeout',
    'Attribute.1.Value': '60',
    'Attribute.2.Name': 'ReceiveMessageWaitTimeSeconds',
    'Attribute.2.Value': '20',
    'Attribute.3.Name': 'RedrivePolicy',
    'Attribute.3.Value': JSON.stringify({
      deadLetterTargetArn: `arn:aws:sqs:ap-south-1:000000000000:${DLQ}`,
      maxReceiveCount: '5',
    }),
  });
  for (const name of [QUEUE, DLQ]) await sqs(queueUrl(endpoint, name), { Action: 'PurgeQueue' });
  say(`queues ${QUEUE} and ${DLQ} ready and empty`);
}

// ---- Main ----------------------------------------------------------------------------------------

async function main(argv) {
  for (const port of MUST_BE_FREE) {
    if (await portInUse(port)) {
      fail(
        port === 3000
          ? 'port 3000 is in use: stop the dev web server first (it shares apps/web/.next with the e2e build)'
          : `port ${String(port)} is in use: stop whatever listens there and try again`,
      );
      return 1;
    }
  }

  const dotEnv = readDotEnv();
  const databaseUrl = e2eDatabaseUrl(dotEnv.DATABASE_URL);
  const endpoint = dotEnv.QUEUE_ENDPOINT ?? 'http://localhost:9324';
  const base = baseEnv(dotEnv, databaseUrl);
  const env = appEnv(base, endpoint);
  const pnpm = isWindows ? 'pnpm.cmd' : 'pnpm';
  const node = process.execPath;
  const requireRoot = createRequire(path.join(ROOT, 'package.json'));
  const tsx = requireRoot.resolve('tsx/cli');
  const prisma = createRequire(path.join(DB_PACKAGE, 'package.json')).resolve('prisma/build/index.js');
  mkdirSync(LOGS, { recursive: true });

  say('starting local infrastructure');
  if ((await run(node, [path.join(ROOT, 'scripts/infra.mjs'), 'up'], { env: { ...base } })) !== 0) {
    fail('pnpm infra:up failed: is Docker running?');
    return 1;
  }

  say(`resetting database "${E2E_DATABASE}" (the dev database is not touched)`);
  if ((await run(node, [prisma, 'migrate', 'reset', '--force'], { cwd: DB_PACKAGE, env: base })) !== 0)
    return 1;
  if ((await run(node, [tsx, path.join(DB_PACKAGE, 'prisma/seed.ts'), '--demo'], { env: base })) !== 0)
    return 1;

  await prepareQueues(endpoint);
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  say('simulator data directory .cloudforge/e2e-data is empty');

  say('building the web app for the e2e API');
  // `next build` and `next start` need NODE_ENV unset (they use production); the URL is baked into the bundle.
  const withoutNodeEnv = { ...base };
  delete withoutNodeEnv.NODE_ENV;
  const webEnv = {
    ...withoutNodeEnv,
    NEXT_PUBLIC_API_URL: `http://localhost:${String(API_PORT)}`,
    NEXT_TELEMETRY_DISABLED: '1',
  };
  if ((await run(pnpm, ['--filter', '@cloudforge/web', 'build'], { env: webEnv })) !== 0) return 1;

  await start('api', node, [tsx, 'apps/api/src/main.ts'], { env });
  await start('worker', node, [tsx, 'apps/worker/src/main.ts'], { env });
  // `output: 'standalone'` (apps/web/next.config.ts): `next start` refuses it, so the standalone server runs, with
  // the static files copied next to it as the Next.js docs describe.
  const standalone = path.join(WEB, '.next/standalone/apps/web');
  cpSync(path.join(WEB, '.next/static'), path.join(standalone, '.next/static'), { recursive: true });
  if (existsSync(path.join(WEB, 'public')))
    cpSync(path.join(WEB, 'public'), path.join(standalone, 'public'), { recursive: true });
  await start('web', node, [path.join(standalone, 'server.js')], {
    cwd: standalone,
    env: { ...webEnv, NODE_ENV: 'production', PORT: String(WEB_PORT), HOSTNAME: 'localhost' },
  });
  await waitFor(`http://localhost:${String(API_PORT)}/healthz`, 'API');
  await waitFor(`http://localhost:${String(WEB_PORT)}/sign-in`, 'web');

  say('running Playwright');
  const playwright = requireRoot.resolve('@playwright/test/cli');
  return run(node, [playwright, 'test', '--config', 'e2e/playwright.config.ts', ...argv], {
    env: {
      ...base,
      E2E_WEB_URL: `http://localhost:${String(WEB_PORT)}`,
      E2E_API_URL: `http://localhost:${String(API_PORT)}`,
      ...(process.env.CI === undefined ? {} : { CI: process.env.CI }),
    },
  });
}

async function finish(code) {
  await stopAll();
  const busy = [];
  for (const port of [API_PORT, WEB_PORT]) if (await portInUse(port)) busy.push(port);
  if (busy.length === 0) say(`teardown done: ports ${String(API_PORT)} and ${String(WEB_PORT)} are free`);
  else fail(`teardown: port(s) ${busy.join(', ')} still in use`);
  process.exit(busy.length === 0 ? code : code || 1);
}

let finishing = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (finishing) return;
    finishing = true;
    fail(`received ${signal}, stopping`);
    void finish(130);
  });
}

let code;
try {
  code = await main(process.argv.slice(2));
} catch (error) {
  fail(error instanceof Error ? error.message : 'failed');
  code = 1;
}
if (!finishing) {
  finishing = true;
  await finish(code);
}
